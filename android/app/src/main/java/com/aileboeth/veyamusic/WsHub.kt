package com.aileboeth.veyamusic

import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/** 同步服务器的实时通道（OkHttp WebSocket，自签名证书按指纹固定） */
object WsHub {
    private val lock = Any()
    private val sockets = HashMap<String, WebSocket>()
    private val closed = LinkedHashSet<String>()
    private var generation = 0L

    private fun event(id: String, type: String, block: JSONObject.() -> Unit = {}) {
        WebHost.emit("ws", JSONObject().put("id", id).put("type", type).apply(block))
    }

    fun open(id: String, url: String, pin: String) {
        val gen = synchronized(lock) {
            if (closed.remove(id)) return
            generation
        }
        val client = Net.client("sync", false, 60_000, pin.ifEmpty { null }).newBuilder()
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(30, TimeUnit.SECONDS)
            .build()
        var ended = false
        var inserted = false
        val ws = client.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val active = synchronized(lock) {
                    if (inserted) sockets[id] === webSocket
                    else !ended && !closed.contains(id) && generation == gen
                }
                if (!active) {
                    webSocket.close(1000, null)
                    return
                }
                event(id, "open")
            }
            override fun onMessage(webSocket: WebSocket, text: String) = event(id, "message") { put("data", text) }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                synchronized(lock) {
                    ended = true
                    if (sockets[id] === webSocket) sockets.remove(id)
                }
                event(id, "close") { put("reason", "连接断开（$code）") }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                synchronized(lock) {
                    ended = true
                    if (sockets[id] === webSocket) sockets.remove(id)
                }
                event(id, "close") { put("reason", t.message ?: "连接失败") }
            }
        })
        val cancelNow = synchronized(lock) {
            if (ended || closed.remove(id) || generation != gen) {
                true
            } else {
                inserted = true
                sockets.put(id, ws)?.close(1000, null)
                false
            }
        }
        if (cancelNow) ws.cancel()
    }

    fun send(id: String, text: String): Boolean {
        val ws = synchronized(lock) { sockets[id] }
        return ws?.send(text) == true
    }

    fun close(id: String) {
        val ws = synchronized(lock) {
            val existing = sockets.remove(id)
            if (existing == null) {
                closed.add(id)
                while (closed.size > 64) closed.remove(closed.first())
            }
            existing
        }
        ws?.close(1000, null)
    }

    fun closeAll() {
        val all = synchronized(lock) {
            generation++
            closed.clear()
            val list = sockets.values.toList()
            sockets.clear()
            list
        }
        for (ws in all) {
            try { ws.close(1000, null) } catch (_: Exception) {}
        }
    }
}
