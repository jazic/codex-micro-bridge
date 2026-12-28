//go:build windows

// Pure-Go Win32 input simulation, foreground app tracking, lock detection, and window activation.
// @author zhongzhaorui
package main

import (
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

var (
	modUser32 = syscall.NewLazyDLL("user32.dll")

	procSendInput                = modUser32.NewProc("SendInput")
	procGetForegroundWindow      = modUser32.NewProc("GetForegroundWindow")
	procGetWindowThreadProcessId = modUser32.NewProc("GetWindowThreadProcessId")
	procSetForegroundWindow      = modUser32.NewProc("SetForegroundWindow")
	procShowWindow               = modUser32.NewProc("ShowWindow")
	procIsIconic                 = modUser32.NewProc("IsIconic")
	procIsWindowVisible          = modUser32.NewProc("IsWindowVisible")
	procEnumWindows              = modUser32.NewProc("EnumWindows")
	procGetWindowTextW           = modUser32.NewProc("GetWindowTextW")
	procAttachThreadInput        = modUser32.NewProc("AttachThreadInput")
	procOpenClipboard            = modUser32.NewProc("OpenClipboard")
	procCloseClipboard           = modUser32.NewProc("CloseClipboard")
	procEmptyClipboard           = modUser32.NewProc("EmptyClipboard")
	procGetClipboardData         = modUser32.NewProc("GetClipboardData")
	procSetClipboardData         = modUser32.NewProc("SetClipboardData")
	procOpenInputDesktop         = modUser32.NewProc("OpenInputDesktop")
	procCloseDesktop             = modUser32.NewProc("CloseDesktop")

	procGlobalAlloc   = modKernel32.NewProc("GlobalAlloc")
	procGlobalSize    = modKernel32.NewProc("GlobalSize")
	procGlobalLock    = modKernel32.NewProc("GlobalLock")
	procGlobalUnlock  = modKernel32.NewProc("GlobalUnlock")
	procGlobalFree    = modKernel32.NewProc("GlobalFree")
	procOpenProcess   = modKernel32.NewProc("OpenProcess")
	procQueryFullName = modKernel32.NewProc("QueryFullProcessImageNameW")
	procGetExitCode   = modKernel32.NewProc("GetExitCodeProcess")
	procGetCurrTid    = modKernel32.NewProc("GetCurrentThreadId")
	procSnapToolhelp  = modKernel32.NewProc("CreateToolhelp32Snapshot")
	procProc32FirstW  = modKernel32.NewProc("Process32FirstW")
	procProc32NextW   = modKernel32.NewProc("Process32NextW")
)

const (
	inputMouse    uint32 = 0
	inputKeyboard uint32 = 1

	keyEventExtended uint32 = 0x0001
	keyEventKeyUp    uint32 = 0x0002

	mouseEventWheel  uint32 = 0x0800
	mouseEventHWheel uint32 = 0x1000

	vkControl uint16 = 0x11
	vkShift   uint16 = 0x10
	vkMenu    uint16 = 0x12
	vkLWin    uint16 = 0x5B
	vkReturn  uint16 = 0x0D
	vkV       uint16 = 0x56

	cfUnicodeText       uintptr = 13
	gmemMoveable        uintptr = 0x0002
	swRestore           uintptr = 9
	processQueryLim     uintptr = 0x1000
	processSynchronize  uintptr = 0x00100000
	th32csSnapProc      uintptr = 0x00000002
	desktopReadObj      uintptr = 0x0001
	stillActive         uint32  = 259
	codexRescanInterval         = 4 * time.Second
)

type winKeyInput struct {
	Typ         uint32
	_           uint32
	WVk         uint16
	WScan       uint16
	DwFlags     uint32
	Time        uint32
	_           uint32
	DwExtraInfo uintptr
	_           [8]byte
}

type winMouseInput struct {
	Typ         uint32
	_           uint32
	Dx          int32
	Dy          int32
	MouseData   uint32
	DwFlags     uint32
	Time        uint32
	_           uint32
	DwExtraInfo uintptr
}

type processEntry32W struct {
	DwSize              uint32
	CntUsage            uint32
	Th32ProcessID       uint32
	Th32DefaultHeapID   uintptr
	Th32ModuleID        uint32
	CntThreads          uint32
	Th32ParentProcessID uint32
	PcPriClassBase      int32
	DwFlags             uint32
	SzExeFile           [260]uint16
}

var (
	_ [40]byte = [unsafe.Sizeof(winKeyInput{})]byte{}
	_ [40]byte = [unsafe.Sizeof(winMouseInput{})]byte{}
)

func isExtendedVK(vk uint16) bool {
	switch vk {
	case 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5C:
		return true
	default:
		return false
	}
}

func makeKeyEvent(vk uint16, up bool) winKeyInput {
	var flags uint32
	if isExtendedVK(vk) {
		flags |= keyEventExtended
	}
	if up {
		flags |= keyEventKeyUp
	}
	return winKeyInput{
		Typ:     inputKeyboard,
		WVk:     vk,
		DwFlags: flags,
	}
}

func sendKeystroke(vk uint16, flagNames []string) {
	var mods []uint16
	for _, f := range flagNames {
		switch strings.ToLower(strings.TrimSpace(f)) {
		case "ctrl", "control", "cmd", "command", "meta":
			mods = append(mods, vkControl)
		case "shift":
			mods = append(mods, vkShift)
		case "alt", "option", "opt":
			mods = append(mods, vkMenu)
		case "win", "super":
			mods = append(mods, vkLWin)
		}
	}

	var inputs []winKeyInput
	for _, m := range mods {
		inputs = append(inputs, makeKeyEvent(m, false))
	}
	inputs = append(inputs, makeKeyEvent(vk, false), makeKeyEvent(vk, true))
	for i := len(mods) - 1; i >= 0; i-- {
		inputs = append(inputs, makeKeyEvent(mods[i], true))
	}
	if len(inputs) > 0 {
		procSendInput.Call(uintptr(len(inputs)), uintptr(unsafe.Pointer(&inputs[0])), unsafe.Sizeof(winKeyInput{}))
	}
}

func sendScroll(dx, dy int32) {
	var inputs []winMouseInput
	if dy != 0 {
		inputs = append(inputs, winMouseInput{
			Typ:       inputMouse,
			MouseData: uint32(dy * 30),
			DwFlags:   mouseEventWheel,
		})
	}
	if dx != 0 {
		inputs = append(inputs, winMouseInput{
			Typ:       inputMouse,
			MouseData: uint32(dx * 30),
			DwFlags:   mouseEventHWheel,
		})
	}
	if len(inputs) > 0 {
		procSendInput.Call(uintptr(len(inputs)), uintptr(unsafe.Pointer(&inputs[0])), unsafe.Sizeof(winMouseInput{}))
	}
}

const maxClipboardChars = 1 << 20

func getClipboardText() (string, bool) {
	r, _, _ := procOpenClipboard.Call(0)
	if r == 0 {
		return "", false
	}
	defer procCloseClipboard.Call()
	hMem, _, _ := procGetClipboardData.Call(cfUnicodeText)
	if hMem == 0 {
		return "", false
	}
	byteSize, _, _ := procGlobalSize.Call(hMem)
	nChars := int(byteSize / 2)
	if nChars <= 0 {
		return "", false
	}
	if nChars > maxClipboardChars {
		nChars = maxClipboardChars
	}
	ptr, _, _ := procGlobalLock.Call(hMem)
	if ptr == 0 {
		return "", false
	}
	defer procGlobalUnlock.Call(hMem)
	u16 := unsafe.Slice((*uint16)(unsafe.Pointer(ptr)), nChars)
	return utf16PtrString(u16), true
}

func setClipboardText(text string) bool {
	r, _, _ := procOpenClipboard.Call(0)
	if r == 0 {
		return false
	}
	defer procCloseClipboard.Call()
	procEmptyClipboard.Call()

	u16 := utf16.Encode([]rune(text))
	u16 = append(u16, 0)
	byteLen := uintptr(len(u16) * 2)
	hMem, _, _ := procGlobalAlloc.Call(gmemMoveable, byteLen)
	if hMem == 0 {
		return false
	}
	ptr, _, _ := procGlobalLock.Call(hMem)
	if ptr == 0 {
		procGlobalFree.Call(hMem)
		return false
	}
	dst := unsafe.Slice((*uint16)(unsafe.Pointer(ptr)), len(u16))
	copy(dst, u16)
	procGlobalUnlock.Call(hMem)

	setRet, _, _ := procSetClipboardData.Call(cfUnicodeText, hMem)
	if setRet == 0 {
		procGlobalFree.Call(hMem)
		return false
	}
	return true
}

func pasteText(text string, submit bool) {
	prev, hadPrev := getClipboardText()
	if !setClipboardText(text) {
		return
	}
	sendKeystroke(vkV, []string{"ctrl"})
	if submit {
		time.AfterFunc(140*time.Millisecond, func() {
			sendKeystroke(vkReturn, nil)
		})
	}
	if hadPrev {
		time.AfterFunc(420*time.Millisecond, func() {
			setClipboardText(prev)
		})
	}
}

func processImageNameByPID(pid uint32) string {
	if pid == 0 {
		return ""
	}
	h, _, _ := procOpenProcess.Call(processQueryLim, 0, uintptr(pid))
	if h == 0 {
		return ""
	}
	defer syscall.CloseHandle(syscall.Handle(h))
	buf := make([]uint16, 512)
	sz := uint32(len(buf))
	r, _, _ := procQueryFullName.Call(h, 0, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&sz)))
	if r == 0 || sz == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:sz])
}

func isProcessAlive(pid uint32) bool {
	if pid == 0 {
		return false
	}
	h, _, _ := procOpenProcess.Call(processQueryLim|processSynchronize, 0, uintptr(pid))
	if h == 0 {
		return false
	}
	defer syscall.CloseHandle(syscall.Handle(h))
	var exitCode uint32
	r, _, _ := procGetExitCode.Call(h, uintptr(unsafe.Pointer(&exitCode)))
	if r == 0 {
		return false
	}
	return exitCode == stillActive
}

func findRunningCodexPID() uint32 {
	snap, _, _ := procSnapToolhelp.Call(th32csSnapProc, 0)
	if snap == uintptr(syscall.InvalidHandle) || snap == 0 {
		return 0
	}
	defer syscall.CloseHandle(syscall.Handle(snap))

	var pe processEntry32W
	pe.DwSize = uint32(unsafe.Sizeof(pe))
	r, _, _ := procProc32FirstW.Call(snap, uintptr(unsafe.Pointer(&pe)))
	for r != 0 {
		exe := utf16PtrString(pe.SzExeFile[:])
		if hostTagForExeName(exe) == "codex" {
			return pe.Th32ProcessID
		}
		pe.DwSize = uint32(unsafe.Sizeof(pe))
		r, _, _ = procProc32NextW.Call(snap, uintptr(unsafe.Pointer(&pe)))
	}
	return 0
}

func windowTitle(hwnd uintptr) string {
	buf := make([]uint16, 256)
	n, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

func activateApp(name string) {
	needle := strings.ToLower(strings.TrimSpace(name))
	if needle == "" {
		needle = "orca"
	}
	fgHwnd, _, _ := procGetForegroundWindow.Call()
	var fgPid uint32
	if fgHwnd != 0 {
		procGetWindowThreadProcessId.Call(fgHwnd, uintptr(unsafe.Pointer(&fgPid)))
		if strings.Contains(strings.ToLower(filepath.Base(processImageNameByPID(fgPid))), needle) {
			return
		}
	}

	var foundHwnd uintptr
	cb := syscall.NewCallback(func(hwnd, _ uintptr) uintptr {
		vis, _, _ := procIsWindowVisible.Call(hwnd)
		if vis == 0 {
			return 1
		}
		var pid uint32
		procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		base := strings.ToLower(filepath.Base(processImageNameByPID(pid)))
		title := strings.ToLower(windowTitle(hwnd))
		if strings.Contains(base, needle) || (title != "" && strings.Contains(title, needle)) {
			foundHwnd = hwnd
			return 0
		}
		return 1
	})
	procEnumWindows.Call(cb, 0)
	if foundHwnd == 0 {
		return
	}
	iconic, _, _ := procIsIconic.Call(foundHwnd)
	if iconic != 0 {
		procShowWindow.Call(foundHwnd, swRestore)
	}
	fgTid, _, _ := procGetWindowThreadProcessId.Call(fgHwnd, 0)
	curTid, _, _ := procGetCurrTid.Call()
	if fgTid != 0 && curTid != 0 && fgTid != curTid {
		procAttachThreadInput.Call(curTid, fgTid, 1)
		procSetForegroundWindow.Call(foundHwnd)
		procAttachThreadInput.Call(curTid, fgTid, 0)
	} else {
		procSetForegroundWindow.Call(foundHwnd)
	}
}

func isWorkstationLocked() bool {
	hDesk, _, _ := procOpenInputDesktop.Call(0, 0, desktopReadObj)
	if hDesk == 0 {
		return true
	}
	procCloseDesktop.Call(hDesk)
	return false
}

type desktopStateTracker struct {
	mu             sync.Mutex
	frontApp       string
	frontHost      string
	screenLocked   bool
	codexPid       uint32
	fgHwnd         uintptr
	fgPid          uint32
	fgExeBase      string
	codexCheckedAt time.Time
}

func newDesktopStateTracker() *desktopStateTracker {
	t := &desktopStateTracker{}
	t.poll(false)
	return t
}

func (t *desktopStateTracker) snapshot() (string, string, bool, uint32) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.frontApp, t.frontHost, t.screenLocked, t.codexPid
}

func (t *desktopStateTracker) poll(emitChanges bool) {
	hwnd, _, _ := procGetForegroundWindow.Call()
	var fgPid uint32
	if hwnd != 0 {
		procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&fgPid)))
	}

	t.mu.Lock()
	prevHwnd, prevPid, cachedExeBase := t.fgHwnd, t.fgPid, t.fgExeBase
	t.mu.Unlock()

	exeBase := cachedExeBase
	if hwnd != prevHwnd || fgPid != prevPid {
		exePath := processImageNameByPID(fgPid)
		exeBase = ""
		if exePath != "" {
			exeBase = filepath.Base(exePath)
		}
		t.mu.Lock()
		t.fgHwnd = hwnd
		t.fgPid = fgPid
		t.fgExeBase = exeBase
		t.mu.Unlock()
	}

	host := hostTagForExeName(exeBase)
	locked := isWorkstationLocked()

	now := time.Now()
	t.mu.Lock()
	codexPid := t.codexPid
	lastCheck := t.codexCheckedAt
	t.mu.Unlock()

	codexChecked := false
	if codexPid != 0 {
		codexChecked = true
		if !isProcessAlive(codexPid) {
			codexPid = 0
		}
	} else if lastCheck.IsZero() || now.Sub(lastCheck) >= codexRescanInterval {
		codexPid = findRunningCodexPID()
		codexChecked = true
	}

	t.mu.Lock()
	frontChanged := exeBase != t.frontApp || host != t.frontHost
	lockChanged := locked != t.screenLocked
	codexDied := t.codexPid != 0 && codexPid == 0
	t.frontApp = exeBase
	t.frontHost = host
	t.screenLocked = locked
	t.codexPid = codexPid
	if codexChecked {
		t.codexCheckedAt = now
	}
	t.mu.Unlock()

	if !emitChanges {
		return
	}
	if frontChanged {
		emitJSON(map[string]any{
			"type":     "frontmost_changed",
			"app":      exeBase,
			"bundleId": exeBase,
			"host":     host,
			"codexPid": codexPid,
		})
	}
	if lockChanged {
		emitJSON(map[string]any{
			"type":   "screen_lock",
			"locked": locked,
		})
	}
	if codexDied {
		emitJSON(map[string]any{
			"type":     "codex_terminated",
			"codexPid": 0,
		})
	}
}

func (t *desktopStateTracker) start(stopCh <-chan struct{}) {
	go func() {
		ticker := time.NewTicker(250 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				t.poll(true)
			}
		}
	}()
}
