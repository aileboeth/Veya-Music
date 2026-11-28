//go:build !windows

package main

import (
	"os"
	"syscall"
)

// preserveOwner 在 root 执行维护命令（如 reset-key / info --url）原子替换 config.json 时保留原文件的属主和属组。
func preserveOwner(src, dst string) {
	fi, err := os.Stat(src)
	if err != nil {
		return
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		_ = os.Chown(dst, int(st.Uid), int(st.Gid))
	}
}
