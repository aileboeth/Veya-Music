package com.aileboeth.veyamusic

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.MutableContextWrapper
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.ArrayDeque
import java.util.Date
import java.util.Locale

/**
 * 整个应用只有一个 WebView，挂在 Application 上：界面关掉（从最近任务划掉）以后页面里的播放逻辑还在跑，
 * 再打开时直接接回去。显示时把它放进 MainActivity，平时用 Application 的 context。
 */
@SuppressLint("StaticFieldLeak")
object WebHost {
    const val URL = "https://appassets.androidplatform.net/assets/www/index.html"
    private var webView: KeepAliveWebView? = null
    private var lastBgRecreateAt = 0L
    private val wrapper by lazy { MutableContextWrapper(VeyaApp.instance) }

    /**
     * 后台播放保活 WebView：
     * Android Activity 退后台或熄屏时会下发 onWindowVisibilityChanged(GONE)，触发 Chromium AwContents
     * 调用 WebContents.onHide()，把页面 setTimeout 和音源 Web Worker（lxWorker）彻底冻结，导致后台切歌/预加载卡死。
     * 正在播放或切歌过渡期保持窗口可见语义（Vue 侧仍通过 app:visible=false 暂停界面动画省电），真正暂停/停止后再恢复原可见性。
     */
    private class KeepAliveWebView(ctx: Context) : WebView(ctx) {
        private var realWindowVisibility: Int = View.VISIBLE

        override fun dispatchWindowVisibilityChanged(visibility: Int) {
            realWindowVisibility = visibility
            if (visibility != View.VISIBLE && PlayerHub.isPlayingOrActive()) {
                super.dispatchWindowVisibilityChanged(View.VISIBLE)
                return
            }
            super.dispatchWindowVisibilityChanged(visibility)
        }

        override fun onWindowVisibilityChanged(visibility: Int) {
            realWindowVisibility = visibility
            if (visibility != View.VISIBLE && PlayerHub.isPlayingOrActive()) {
                super.onWindowVisibilityChanged(View.VISIBLE)
                return
            }
            super.onWindowVisibilityChanged(visibility)
        }

        override fun onVisibilityChanged(changedView: View, visibility: Int) {
            if (visibility != View.VISIBLE && PlayerHub.isPlayingOrActive()) {
                super.onVisibilityChanged(changedView, View.VISIBLE)
                return
            }
            super.onVisibilityChanged(changedView, visibility)
        }

        fun forceWindowVisible() {
            super.onWindowVisibilityChanged(View.VISIBLE)
        }

        fun syncWindowVisibility() {
            if (!PlayerHub.isPlayingOrActive() && realWindowVisibility != View.VISIBLE) {
                super.onWindowVisibilityChanged(realWindowVisibility)
            }
        }
    }
    /** 最近的页面与原生诊断日志（排查后台断播 / 媒体控件问题用，设置里可以导出） */
    val logs = ArrayDeque<String>()
    private val timeFmt = SimpleDateFormat("HH:mm:ss.SSS", Locale.US)

    fun log(line: String) {
        synchronized(logs) {
            val stamp = timeFmt.format(Date())
            logs.addLast("$stamp $line")
            while (logs.size > 600) logs.removeFirst()
        }
    }

    fun nativeLog(tag: String, msg: String) {
        Log.i("VeyaNative", "[$tag] $msg")
        log("[N/$tag] $msg")
    }

    /** 没有界面时也要能跑（例如播放服务先启动）：建好 WebView 但不显示 */
    fun ensure(): WebView = webView ?: create()

    /** 退后台播放或切歌时防止 WebView / JS 定时器与 Web Worker 被 Chromium onHide() 暂停或冻结 */
    fun keepAliveForPlayback() {
        VeyaApp.main.post {
            val wv = webView ?: return@post
            try {
                wv.forceWindowVisible()
                wv.onResume()
                wv.resumeTimers()
            } catch (_: Exception) {}
        }
    }

    /** 真正暂停/停止播放后恢复真实窗口可见性，避免闲置后台耗电 */
    fun releasePlaybackKeepAlive() {
        VeyaApp.main.post {
            val wv = webView ?: return@post
            try {
                wv.syncWindowVisibility()
            } catch (_: Exception) {}
        }
    }

    fun attach(activity: Activity): WebView {
        val wv = ensure()
        wrapper.baseContext = activity
        (wv.parent as? ViewGroup)?.removeView(wv)
        try {
            wv.onResume()
            wv.resumeTimers()
        } catch (_: Exception) {}
        return wv
    }

    fun detach(activity: Activity) {
        val wv = webView ?: return
        if (wrapper.baseContext === activity) {
            wrapper.baseContext = VeyaApp.instance
            (wv.parent as? ViewGroup)?.removeView(wv)
        }
    }

    fun isAttachedTo(activity: Activity): Boolean = webView != null && wrapper.baseContext === activity

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private fun create(): KeepAliveWebView {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        val wv = KeepAliveWebView(wrapper)
        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(VeyaApp.instance))
            .build()
        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            textZoom = 100
            setSupportZoom(false)
            builtInZoomControls = false
            // 页面在 https 下，封面图很多是 http
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            userAgentString = "$userAgentString VeyaMusic/${BuildConfig.VERSION_NAME}"
        }
        wv.setBackgroundColor(0)
        wv.isVerticalScrollBarEnabled = false
        wv.overScrollMode = WebView.OVER_SCROLL_NEVER
        // 锁定 WebView 独立渲染进程为重要优先级：退后台 / 熄屏时避免被系统 Freezer 降级冻结或优先杀掉，
        // 保证音源脚本 Worker 与下一首预加载在后台持续可用
        if (Build.VERSION.SDK_INT >= 26) {
            wv.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        }
        wv.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == "appassets.androidplatform.net") return false
                // 页面里点到的外部链接用浏览器打开
                if (url.scheme == "http" || url.scheme == "https") {
                    try {
                        VeyaApp.instance.startActivity(Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    } catch (_: Exception) {}
                }
                return true
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                // 页面进程被系统杀掉：清理旧连接并重建一个（播放中的歌由原生播放器继续放）
                val prio = if (Build.VERSION.SDK_INT >= 26) detail.rendererPriorityAtExit() else -1
                nativeLog("WebHost", "render process gone (crash=${detail.didCrash()}, prio=$prio, playing=${PlayerHub.isPlayingOrActive()})")
                WsHub.closeAll()
                Bridge.clearResults()
                (view.parent as? ViewGroup)?.removeView(view)
                view.destroy()
                webView = null
                val act = MainActivity.current
                if (act != null) {
                    act.reattachWeb()
                } else if (PlayerHub.isPlayingOrActive() || PlaybackService.instance != null) {
                    val now = SystemClock.elapsedRealtime()
                    if (now - lastBgRecreateAt > 5_000L) {
                        lastBgRecreateAt = now
                        VeyaApp.main.post { if (webView == null && MainActivity.current == null) ensure() }
                    }
                }
                return true
            }
        }
        wv.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                val line = "${m.messageLevel().name.take(1)} ${m.message()} (${m.sourceId()?.substringAfterLast('/')}:${m.lineNumber()})"
                when (m.messageLevel()) {
                    ConsoleMessage.MessageLevel.ERROR -> Log.e("VeyaJS", line)
                    ConsoleMessage.MessageLevel.WARNING -> Log.w("VeyaJS", line)
                    else -> Log.d("VeyaJS", line)
                }
                log(line)
                return true
            }
        }
        wv.addJavascriptInterface(Bridge, "VeyaNative")
        wv.loadUrl(URL)
        webView = wv
        return wv
    }

    fun eval(js: String) {
        VeyaApp.main.post { webView?.evaluateJavascript(js, null) }
    }

    /** 原生 → 页面的事件 */
    fun emit(name: String, data: Any?) {
        val json = when (data) {
            null -> "null"
            is JSONObject -> data.toString()
            is String -> data
            else -> JSONObject.wrap(data)?.toString() ?: "null"
        }
        eval("window.__veyaNative&&__veyaNative.emit(${JSONObject.quote(name)},${JSONObject.quote(json)})")
    }

    fun ready(id: String) = eval("window.__veyaNative&&__veyaNative.ready(${JSONObject.quote(id)})")

    fun evalWithResult(js: String, cb: (String?) -> Unit) {
        VeyaApp.main.post {
            val wv = webView
            if (wv == null) cb(null) else wv.evaluateJavascript(js) { cb(it) }
        }
    }

    fun openExternal(url: String) {
        VeyaApp.instance.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
}
