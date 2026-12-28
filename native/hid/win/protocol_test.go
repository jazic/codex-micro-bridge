// Unit tests for cross-platform HID framing and MADE90 config protocol.
// @author zhongzhaorui
package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"testing"
)

func TestCRC16AndConfigFrame(t *testing.T) {
	req := []byte{0x02, 29, 31, 0x00}
	frame := buildConfigFrame(0x02, 0x83, req, 0x0001)
	if frame[0] != 0x02 || frame[1] != 0x83 {
		t.Fatalf("unexpected header: %x %x", frame[0], frame[1])
	}
	plen := binary.LittleEndian.Uint16(frame[2:4])
	route := binary.LittleEndian.Uint16(frame[4:6])
	crc := binary.LittleEndian.Uint16(frame[6:8])
	if plen != 4 || route != 0x0001 {
		t.Fatalf("unexpected plen=%d route=%d", plen, route)
	}
	if crc != crc16CcittFalse(req) {
		t.Fatalf("crc mismatch: got 0x%04x want 0x%04x", crc, crc16CcittFalse(req))
	}
	if !bytes.Equal(frame[8:12], req) {
		t.Fatalf("payload mismatch")
	}
}

func TestEncodeAndDecodeRPCRoundTrip(t *testing.T) {
	obj := map[string]any{
		"id":     42,
		"method": "v.oai.thstatus",
		"params": []map[string]any{
			{"id": 0, "c": 16777215, "b": 1, "e": 1, "s": 0.5, "sk": 0, "sa": 0},
			{"id": 1, "c": 44287, "b": 0.8, "e": 2, "s": 0.5, "sk": 0, "sa": 1},
		},
	}
	raw, err := json.Marshal(obj)
	if err != nil {
		t.Fatal(err)
	}
	frames := encodeRPCFrames(raw, false, 64)
	if len(frames) < 2 {
		t.Fatalf("expected multi-chunk RPC payload, got %d chunk(s)", len(frames))
	}

	var rxBuf []byte
	var msgs []decodedMessage
	for _, fr := range frames {
		if len(fr) != 64 || fr[0] != ReportID || fr[1] != FrameMarker {
			t.Fatalf("bad frame header: len=%d bytes=%x", len(fr), fr[:4])
		}
		msgs = append(msgs, decodeRPCReport(fr, &rxBuf)...)
	}
	if len(msgs) != 1 || msgs[0].Type != "rpc_rx" {
		t.Fatalf("expected 1 rpc_rx message, got %+v", msgs)
	}
}

func TestConfigParserStripsWindowsZeroReportID(t *testing.T) {
	p := newConfigParser()
	// 65-byte Windows report with leading 0x00 and 01 2E (codexMode=true)
	rep := make([]byte, 65)
	rep[1] = 0x01
	rep[2] = 0x2E
	binary.LittleEndian.PutUint16(rep[3:5], 2)
	binary.LittleEndian.PutUint16(rep[5:7], 0x0001)
	rep[9] = 0x00
	rep[10] = 0x01
	p.parseReport(rep)
	if !p.routeConfirmed || !p.codexKnown || !p.codexActive {
		t.Fatalf("expected confirmed route and codexActive=true")
	}

	// Active layer response (layer 2 -> base 2)
	layerRep := make([]byte, 65)
	layerRep[1] = 0x02
	layerRep[2] = 0x01
	binary.LittleEndian.PutUint16(layerRep[3:5], 1)
	layerRep[9] = 0x02
	lr := p.parseReport(layerRep)
	if lr.NeedKeymapLayer == nil || *lr.NeedKeymapLayer != 2 {
		t.Fatalf("expected NeedKeymapLayer=2")
	}

	// Feed all 5 numpad matrix chunks
	ranges := [][2]uint8{{29, 31}, {47, 49}, {64, 67}, {82, 84}, {94, 96}}
	var gotKeymap map[string]any
	for _, rg := range ranges {
		count := int(rg[1]-rg[0]) + 1
		chunk := make([]byte, 65)
		chunk[1] = 0x02
		chunk[2] = 0x03
		binary.LittleEndian.PutUint16(chunk[3:5], uint16(3+count*4))
		chunk[9] = 0x02
		chunk[10] = rg[0]
		chunk[11] = rg[1]
		for i := 0; i < count; i++ {
			off := 12 + i*4
			chunk[off+2] = 0x84
			chunk[off+3] = uint8(i)
		}
		res := p.parseReport(chunk)
		if res.KeymapPayload != nil {
			gotKeymap = res.KeymapPayload
		}
	}
	if gotKeymap == nil {
		t.Fatalf("expected made90_keymap after all 16 entries")
	}
}

func TestHostTagForExeName(t *testing.T) {
	cases := map[string]string{
		`C:\Users\User\AppData\Local\Programs\Antigravity\Antigravity.exe`: "agy",
		`C:\Users\User\AppData\Local\Programs\Orca\Orca.exe`:               "orca",
		`C:\Program Files\WindowsApps\OpenAI.ChatGPT\ChatGPT.exe`:          "codex",
		`C:\Program Files\Codex\Codex.exe`:                                 "codex",
		`C:\Program Files\Google\Chrome\Application\chrome.exe`:            "",
	}
	for in, want := range cases {
		if got := hostTagForExeName(in); got != want {
			t.Fatalf("hostTagForExeName(%q)=%q want %q", in, got, want)
		}
	}
}
