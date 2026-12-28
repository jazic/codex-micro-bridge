//go:build windows

// Pure-Go Win32 HID transport for Codex Micro / MADE90 (0x303A:0x8360).
// @author zhongzhaorui
package main

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var (
	modSetupAPI = syscall.NewLazyDLL("setupapi.dll")
	modHID      = syscall.NewLazyDLL("hid.dll")
	modKernel32 = syscall.NewLazyDLL("kernel32.dll")

	procSetupDiGetClassDevsW             = modSetupAPI.NewProc("SetupDiGetClassDevsW")
	procSetupDiEnumDeviceInterfaces      = modSetupAPI.NewProc("SetupDiEnumDeviceInterfaces")
	procSetupDiGetDeviceInterfaceDetailW = modSetupAPI.NewProc("SetupDiGetDeviceInterfaceDetailW")
	procSetupDiDestroyDeviceInfoList     = modSetupAPI.NewProc("SetupDiDestroyDeviceInfoList")

	procHidDGetHidGuid           = modHID.NewProc("HidD_GetHidGuid")
	procHidDGetAttributes        = modHID.NewProc("HidD_GetAttributes")
	procHidDGetPreparsedData     = modHID.NewProc("HidD_GetPreparsedData")
	procHidDFreePreparsedData    = modHID.NewProc("HidD_FreePreparsedData")
	procHidPGetCaps              = modHID.NewProc("HidP_GetCaps")
	procHidDGetProductString     = modHID.NewProc("HidD_GetProductString")
	procHidDGetManufacturerStr   = modHID.NewProc("HidD_GetManufacturerString")
	procHidDGetSerialNumberStr   = modHID.NewProc("HidD_GetSerialNumberString")
	procHidDSetNumInputBuffers   = modHID.NewProc("HidD_SetNumInputBuffers")

	procCreateEventW       = modKernel32.NewProc("CreateEventW")
	procSetEvent           = modKernel32.NewProc("SetEvent")
	procResetEvent         = modKernel32.NewProc("ResetEvent")
	procWaitForSingleObj   = modKernel32.NewProc("WaitForSingleObject")
	procWaitForMultiObj    = modKernel32.NewProc("WaitForMultipleObjects")
	procGetOverlappedRes   = modKernel32.NewProc("GetOverlappedResult")
	procCancelIoEx         = modKernel32.NewProc("CancelIoEx")
)

const (
	digcfPresent         = 0x00000002
	digcfDeviceInterface = 0x00000010
	hidpStatusSuccess    = 0x00110000
	fileFlagOverlapped   = 0x40000000
	errIOPending         = syscall.Errno(997)
	waitObject0          = 0x00000000
	waitTimeout          = 0x00000102
)

type winGUID struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

type spDeviceInterfaceData struct {
	CbSize             uint32
	InterfaceClassGuid winGUID
	Flags              uint32
	Reserved           uintptr
}

type hiddAttributes struct {
	Size          uint32
	VendorID      uint16
	ProductID     uint16
	VersionNumber uint16
	_             uint16
}

type hidpCaps struct {
	Usage                    uint16
	UsagePage                uint16
	InputReportByteLength    uint16
	OutputReportByteLength   uint16
	FeatureReportByteLength  uint16
	Reserved                 [17]uint16
	NumberLinkCollectionNodes uint16
	NumberInputButtonCaps    uint16
	NumberInputValueCaps     uint16
	NumberInputDataIndices   uint16
	NumberOutputButtonCaps   uint16
	NumberOutputValueCaps    uint16
	NumberOutputDataIndices  uint16
	NumberFeatureButtonCaps  uint16
	NumberFeatureValueCaps   uint16
	NumberFeatureDataIndices uint16
}

var (
	_ [16]byte = [unsafe.Sizeof(winGUID{})]byte{}
	_ [32]byte = [unsafe.Sizeof(spDeviceInterfaceData{})]byte{}
	_ [12]byte = [unsafe.Sizeof(hiddAttributes{})]byte{}
	_ [64]byte = [unsafe.Sizeof(hidpCaps{})]byte{}
)

type hidEndpoint struct {
	path         string
	handle       syscall.Handle
	caps         hidpCaps
	product      string
	manufacturer string
	serial       string
}

func utf16PtrString(buf []uint16) string {
	for i, v := range buf {
		if v == 0 {
			return syscall.UTF16ToString(buf[:i])
		}
	}
	return syscall.UTF16ToString(buf)
}

func readHIDString(proc *syscall.LazyProc, h syscall.Handle) string {
	buf := make([]uint16, 128)
	r, _, _ := proc.Call(uintptr(h), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)*2))
	if r == 0 {
		return ""
	}
	return strings.TrimSpace(utf16PtrString(buf))
}

func openMatchingInterface(wantUsagePage, wantUsage uint16) (*hidEndpoint, error) {
	var guid winGUID
	procHidDGetHidGuid.Call(uintptr(unsafe.Pointer(&guid)))

	devInfo, _, err := procSetupDiGetClassDevsW.Call(
		uintptr(unsafe.Pointer(&guid)),
		0,
		0,
		digcfPresent|digcfDeviceInterface,
	)
	if devInfo == uintptr(syscall.InvalidHandle) || devInfo == 0 {
		return nil, fmt.Errorf("SetupDiGetClassDevsW failed: %v", err)
	}
	defer procSetupDiDestroyDeviceInfoList.Call(devInfo)

	for idx := uint32(0); idx < 256; idx++ {
		var ifData spDeviceInterfaceData
		ifData.CbSize = uint32(unsafe.Sizeof(ifData))
		ok, _, _ := procSetupDiEnumDeviceInterfaces.Call(
			devInfo,
			0,
			uintptr(unsafe.Pointer(&guid)),
			uintptr(idx),
			uintptr(unsafe.Pointer(&ifData)),
		)
		if ok == 0 {
			break
		}

		var reqSize uint32
		procSetupDiGetDeviceInterfaceDetailW.Call(
			devInfo,
			uintptr(unsafe.Pointer(&ifData)),
			0,
			0,
			uintptr(unsafe.Pointer(&reqSize)),
			0,
		)
		if reqSize < 8 || reqSize > 4096 {
			continue
		}
		detailBuf := make([]byte, reqSize)
		// 64-bit Windows SP_DEVICE_INTERFACE_DETAIL_DATA_W cbSize == 8
		detailBuf[0] = 8
		detailBuf[1] = 0
		detailBuf[2] = 0
		detailBuf[3] = 0
		okDetail, _, _ := procSetupDiGetDeviceInterfaceDetailW.Call(
			devInfo,
			uintptr(unsafe.Pointer(&ifData)),
			uintptr(unsafe.Pointer(&detailBuf[0])),
			uintptr(reqSize),
			0,
			0,
		)
		if okDetail == 0 {
			continue
		}
		u16 := unsafe.Slice((*uint16)(unsafe.Pointer(&detailBuf[4])), (reqSize-4)/2)
		devPath := utf16PtrString(u16)
		if devPath == "" {
			continue
		}
		pathPtr, err := syscall.UTF16PtrFromString(devPath)
		if err != nil {
			continue
		}
		h, openErr := syscall.CreateFile(
			pathPtr,
			syscall.GENERIC_READ|syscall.GENERIC_WRITE,
			syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE,
			nil,
			syscall.OPEN_EXISTING,
			fileFlagOverlapped,
			0,
		)
		if openErr != nil || h == syscall.InvalidHandle {
			continue
		}

		var attr hiddAttributes
		attr.Size = uint32(unsafe.Sizeof(attr))
		rAttr, _, _ := procHidDGetAttributes.Call(uintptr(h), uintptr(unsafe.Pointer(&attr)))
		if rAttr == 0 || attr.VendorID != TargetVendorID || attr.ProductID != TargetProductID {
			syscall.CloseHandle(h)
			continue
		}

		var preparsed uintptr
		rPP, _, _ := procHidDGetPreparsedData.Call(uintptr(h), uintptr(unsafe.Pointer(&preparsed)))
		if rPP == 0 || preparsed == 0 {
			syscall.CloseHandle(h)
			continue
		}
		var caps hidpCaps
		status, _, _ := procHidPGetCaps.Call(preparsed, uintptr(unsafe.Pointer(&caps)))
		procHidDFreePreparsedData.Call(preparsed)
		if uint32(status) != hidpStatusSuccess {
			syscall.CloseHandle(h)
			continue
		}
		if caps.UsagePage != wantUsagePage || caps.Usage != wantUsage {
			syscall.CloseHandle(h)
			continue
		}

		procHidDSetNumInputBuffers.Call(uintptr(h), 64)
		return &hidEndpoint{
			path:         devPath,
			handle:       h,
			caps:         caps,
			product:      readHIDString(procHidDGetProductString, h),
			manufacturer: readHIDString(procHidDGetManufacturerStr, h),
			serial:       readHIDString(procHidDGetSerialNumberStr, h),
		}, nil
	}
	return nil, nil
}

func createManualEvent() (syscall.Handle, error) {
	h, _, err := procCreateEventW.Call(0, 1, 0, 0)
	if h == 0 {
		return 0, err
	}
	return syscall.Handle(h), nil
}

func overlappedWrite(h syscall.Handle, data []byte, wrEv syscall.Handle) error {
	if h == 0 || h == syscall.InvalidHandle {
		return errors.New("device_not_connected")
	}
	procResetEvent.Call(uintptr(wrEv))
	var ov syscall.Overlapped
	ov.HEvent = wrEv
	var written uint32
	err := syscall.WriteFile(h, data, &written, &ov)
	if err == nil {
		return nil
	}
	if err != errIOPending {
		return err
	}
	waitRet, _, _ := procWaitForSingleObj.Call(uintptr(wrEv), 500)
	if waitRet != waitObject0 {
		procCancelIoEx.Call(uintptr(h), uintptr(unsafe.Pointer(&ov)))
		return errors.New("write_timeout")
	}
	var resBytes uint32
	r, _, gErr := procGetOverlappedRes.Call(uintptr(h), uintptr(unsafe.Pointer(&ov)), uintptr(unsafe.Pointer(&resBytes)), 0)
	if r == 0 {
		return gErr
	}
	return nil
}

type hidManager struct {
	mu            sync.Mutex
	mainWriteMu   sync.Mutex
	configWriteMu sync.Mutex
	mainEp        *hidEndpoint
	mainWrEv      syscall.Handle
	configEp      *hidEndpoint
	configWrEv    syscall.Handle
	parser        *configParser
	probeMode     bool
	probeKeymap   bool
	rawFrameMode  bool
	stopCh        chan struct{}
	stopEv        syscall.Handle
}

func newHIDManager(probeMode, probeKeymap, rawFrameMode bool) *hidManager {
	stopEv, _ := createManualEvent()
	return &hidManager{
		parser:       newConfigParser(),
		probeMode:    probeMode,
		probeKeymap:  probeKeymap,
		rawFrameMode: rawFrameMode,
		stopCh:       make(chan struct{}),
		stopEv:       stopEv,
	}
}

func (m *hidManager) closeAll() {
	procSetEvent.Call(uintptr(m.stopEv))
	close(m.stopCh)

	m.mainWriteMu.Lock()
	m.configWriteMu.Lock()
	m.mu.Lock()
	defer m.mu.Unlock()
	defer m.configWriteMu.Unlock()
	defer m.mainWriteMu.Unlock()
	if m.mainEp != nil {
		syscall.CloseHandle(m.mainEp.handle)
		m.mainEp = nil
	}
	if m.mainWrEv != 0 {
		syscall.CloseHandle(m.mainWrEv)
		m.mainWrEv = 0
	}
	if m.configEp != nil {
		syscall.CloseHandle(m.configEp.handle)
		m.configEp = nil
	}
	if m.configWrEv != 0 {
		syscall.CloseHandle(m.configWrEv)
		m.configWrEv = 0
	}
	if m.stopEv != 0 {
		syscall.CloseHandle(m.stopEv)
		m.stopEv = 0
	}
}

func (m *hidManager) isMainConnected() (bool, map[string]any) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.mainEp == nil {
		return false, nil
	}
	return true, map[string]any{
		"product":            m.mainEp.product,
		"manufacturer":       m.mainEp.manufacturer,
		"transport":          "USB",
		"serial":             m.mainEp.serial,
		"vendorId":           TargetVendorID,
		"productId":          TargetProductID,
		"usagePage":          TargetUsagePage,
		"usage":              TargetUsage,
		"maxInputReportSize": int(m.mainEp.caps.InputReportByteLength),
		"maxOutputReportSize": int(m.mainEp.caps.OutputReportByteLength),
		"deviceKind":         deviceKindForNames(m.mainEp.product, m.mainEp.manufacturer),
	}
}

func (m *hidManager) isConfigConnected() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.configEp != nil
}

func (m *hidManager) sendRPC(obj any, rawMode bool) error {
	payload, err := marshalCompactJSON(obj)
	if err != nil {
		return err
	}
	m.mainWriteMu.Lock()
	defer m.mainWriteMu.Unlock()

	m.mu.Lock()
	ep := m.mainEp
	wrEv := m.mainWrEv
	m.mu.Unlock()
	if ep == nil || wrEv == 0 {
		return errors.New("device_not_connected")
	}
	outLen := int(ep.caps.OutputReportByteLength)
	frames := encodeRPCFrames(payload, rawMode || m.rawFrameMode, outLen)
	for i, fr := range frames {
		if err := overlappedWrite(ep.handle, fr, wrEv); err != nil {
			emitJSON(map[string]any{
				"type":    "tx_error",
				"error":   err.Error(),
				"rawMode": rawMode || m.rawFrameMode,
			})
			return err
		}
		if i+1 < len(frames) {
			time.Sleep(2 * time.Millisecond)
		}
	}
	return nil
}

func (m *hidManager) sendConfigFrame(module, cmd byte, payload []byte, route uint16) bool {
	m.configWriteMu.Lock()
	defer m.configWriteMu.Unlock()

	m.mu.Lock()
	ep := m.configEp
	wrEv := m.configWrEv
	m.mu.Unlock()
	if ep == nil || wrEv == 0 {
		return false
	}
	frame := buildConfigFrame(module, cmd, payload, route)
	outLen := int(ep.caps.OutputReportByteLength)
	if outLen < ReportSize {
		outLen = ReportSize
	}
	buf := make([]byte, outLen)
	if outLen >= ReportSize+1 {
		buf[0] = 0x00
		copy(buf[1:], frame[:])
	} else {
		copy(buf, frame[:])
	}
	return overlappedWrite(ep.handle, buf, wrEv) == nil
}

func (m *hidManager) startMade90KeymapRead() {
	m.mu.Lock()
	hasCfg := m.configEp != nil
	route := m.parser.route
	m.parser.keymapEmitted = false
	m.parser.entries = make(map[string]numpadEntry, 16)
	m.parser.routeConfirmed = false
	m.mu.Unlock()
	if !hasCfg {
		return
	}

	m.sendConfigFrame(0x01, 0xAE, nil, route)
	time.AfterFunc(40*time.Millisecond, func() {
		m.sendConfigFrame(0x02, 0x81, nil, route)
	})
	time.AfterFunc(450*time.Millisecond, func() {
		m.mu.Lock()
		confirmed := m.parser.routeConfirmed
		curRoute := m.parser.route
		hasCfgNow := m.configEp != nil
		if !confirmed && hasCfgNow && curRoute != 0x0000 {
			m.parser.route = 0x0000
		}
		m.mu.Unlock()
		if !confirmed && hasCfgNow && curRoute != 0x0000 {
			m.sendConfigFrame(0x01, 0xAE, nil, 0x0000)
			time.AfterFunc(40*time.Millisecond, func() {
				m.sendConfigFrame(0x02, 0x81, nil, 0x0000)
			})
		}
	})
}

func (m *hidManager) requestNumpadKeymapForLayer(layer uint8) {
	ranges := [][2]uint8{{29, 31}, {47, 49}, {64, 67}, {82, 84}, {94, 96}}
	for i, rg := range ranges {
		startIdx := rg[0]
		endIdx := rg[1]
		delay := time.Duration(i+1) * 35 * time.Millisecond
		time.AfterFunc(delay, func() {
			m.mu.Lock()
			route := m.parser.route
			m.mu.Unlock()
			req := []byte{layer, startIdx, endIdx, 0x00}
			m.sendConfigFrame(0x02, 0x83, req, route)
		})
	}
}

func (m *hidManager) runMainReader(ep *hidEndpoint) {
	rdEv, err := createManualEvent()
	if err != nil {
		return
	}
	defer syscall.CloseHandle(rdEv)

	inLen := int(ep.caps.InputReportByteLength)
	if inLen < ReportSize {
		inLen = ReportSize
	}
	buf := make([]byte, inLen)
	var rxBuf []byte

	for {
		procResetEvent.Call(uintptr(rdEv))
		var ov syscall.Overlapped
		ov.HEvent = rdEv
		var readBytes uint32
		rErr := syscall.ReadFile(ep.handle, buf, &readBytes, &ov)
		if rErr == errIOPending {
			handles := [2]syscall.Handle{m.stopEv, rdEv}
			wRet, _, _ := procWaitForMultiObj.Call(2, uintptr(unsafe.Pointer(&handles[0])), 0, 0xFFFFFFFF)
			if wRet == waitObject0 {
				procCancelIoEx.Call(uintptr(ep.handle), uintptr(unsafe.Pointer(&ov)))
				return
			}
			var got uint32
			okRes, _, _ := procGetOverlappedRes.Call(uintptr(ep.handle), uintptr(unsafe.Pointer(&ov)), uintptr(unsafe.Pointer(&got)), 0)
			if okRes == 0 {
				break
			}
			readBytes = got
		} else if rErr != nil {
			break
		}
		if readBytes > 0 {
			for _, msg := range decodeRPCReport(buf[:readBytes], &rxBuf) {
				emitJSON(msg)
			}
		}
	}

	m.mainWriteMu.Lock()
	m.mu.Lock()
	disconnected := false
	if m.mainEp == ep {
		syscall.CloseHandle(ep.handle)
		if m.mainWrEv != 0 {
			syscall.CloseHandle(m.mainWrEv)
			m.mainWrEv = 0
		}
		m.mainEp = nil
		disconnected = true
	}
	m.mu.Unlock()
	m.mainWriteMu.Unlock()
	if disconnected {
		emitJSON(map[string]any{"type": "device_disconnected"})
	}
}

func (m *hidManager) runConfigReader(ep *hidEndpoint) {
	rdEv, err := createManualEvent()
	if err != nil {
		return
	}
	defer syscall.CloseHandle(rdEv)

	inLen := int(ep.caps.InputReportByteLength)
	if inLen < ReportSize {
		inLen = ReportSize
	}
	buf := make([]byte, inLen)

	for {
		procResetEvent.Call(uintptr(rdEv))
		var ov syscall.Overlapped
		ov.HEvent = rdEv
		var readBytes uint32
		rErr := syscall.ReadFile(ep.handle, buf, &readBytes, &ov)
		if rErr == errIOPending {
			handles := [2]syscall.Handle{m.stopEv, rdEv}
			wRet, _, _ := procWaitForMultiObj.Call(2, uintptr(unsafe.Pointer(&handles[0])), 0, 0xFFFFFFFF)
			if wRet == waitObject0 {
				procCancelIoEx.Call(uintptr(ep.handle), uintptr(unsafe.Pointer(&ov)))
				return
			}
			var got uint32
			okRes, _, _ := procGetOverlappedRes.Call(uintptr(ep.handle), uintptr(unsafe.Pointer(&ov)), uintptr(unsafe.Pointer(&got)), 0)
			if okRes == 0 {
				break
			}
			readBytes = got
		} else if rErr != nil {
			break
		}
		if readBytes > 0 {
			m.mu.Lock()
			parsed := m.parser.parseReport(buf[:readBytes])
			m.mu.Unlock()
			if parsed.BatteryEvent != nil {
				emitJSON(map[string]any{"type": "config_battery", "battery": *parsed.BatteryEvent})
			}
			if parsed.CodexModeEvent != nil {
				emitJSON(map[string]any{"type": "made90_codex_mode", "codexMode": *parsed.CodexModeEvent})
			}
			if parsed.NeedKeymapLayer != nil {
				go m.requestNumpadKeymapForLayer(*parsed.NeedKeymapLayer)
			}
			if parsed.KeymapPayload != nil {
				emitJSON(parsed.KeymapPayload)
			}
		}
	}

	m.configWriteMu.Lock()
	m.mu.Lock()
	if m.configEp == ep {
		syscall.CloseHandle(ep.handle)
		if m.configWrEv != 0 {
			syscall.CloseHandle(m.configWrEv)
			m.configWrEv = 0
		}
		m.configEp = nil
	}
	m.mu.Unlock()
	m.configWriteMu.Unlock()
}

func (m *hidManager) scanOnce() {
	m.mu.Lock()
	needMain := m.mainEp == nil
	needCfg := m.configEp == nil
	m.mu.Unlock()

	if needMain {
		if ep, _ := openMatchingInterface(TargetUsagePage, TargetUsage); ep != nil {
			wrEv, err := createManualEvent()
			if err != nil {
				syscall.CloseHandle(ep.handle)
			} else {
				m.mu.Lock()
				if m.mainEp == nil {
					m.mainEp = ep
					m.mainWrEv = wrEv
					_, devInfo := func() (bool, map[string]any) {
						return true, map[string]any{
							"product":             ep.product,
							"manufacturer":        ep.manufacturer,
							"transport":           "USB",
							"serial":              ep.serial,
							"vendorId":            TargetVendorID,
							"productId":           TargetProductID,
							"usagePage":           TargetUsagePage,
							"usage":               TargetUsage,
							"maxInputReportSize":  int(ep.caps.InputReportByteLength),
							"maxOutputReportSize": int(ep.caps.OutputReportByteLength),
							"deviceKind":          deviceKindForNames(ep.product, ep.manufacturer),
						}
					}()
					m.mu.Unlock()
					emitJSON(map[string]any{
						"type":            "device_connected",
						"device":          devInfo,
						"inputMonitoring": "granted",
					})
					go m.runMainReader(ep)
				} else {
					m.mu.Unlock()
					syscall.CloseHandle(wrEv)
					syscall.CloseHandle(ep.handle)
				}
			}
		}
	}

	if needCfg {
		if ep, _ := openMatchingInterface(ConfigUsagePage, ConfigUsage); ep != nil {
			wrEv, err := createManualEvent()
			if err != nil {
				syscall.CloseHandle(ep.handle)
			} else {
				m.mu.Lock()
				if m.configEp == nil {
					m.configEp = ep
					m.configWrEv = wrEv
					m.mu.Unlock()
					go m.runConfigReader(ep)
					if !m.probeMode && !m.probeKeymap {
						time.AfterFunc(350*time.Millisecond, func() {
							m.startMade90KeymapRead()
						})
					}
				} else {
					m.mu.Unlock()
					syscall.CloseHandle(wrEv)
					syscall.CloseHandle(ep.handle)
				}
			}
		}
	}
}

func (m *hidManager) startHotplugScanner() {
	m.scanOnce()
	go func() {
		ticker := time.NewTicker(2 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-m.stopCh:
				return
			case <-ticker.C:
				m.scanOnce()
			}
		}
	}()
}
