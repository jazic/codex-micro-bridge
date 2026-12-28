#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreFoundation/CoreFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <IOKit/hid/IOHIDLib.h>
#import <IOKit/hid/IOHIDManager.h>

#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static const uint32_t kTargetVendorID = 0x303A;
static const uint32_t kTargetProductID = 0x8360;
static const uint32_t kTargetUsagePage = 0xFF00;
static const uint32_t kTargetUsage = 0x01;
static const uint32_t kConfigUsagePage = 0xFF60;
static const uint32_t kConfigUsage = 0x61;
static const uint8_t kReportID = 0x06;
#define kReportSize 64
static const uint8_t kFrameMarker = 0x02;
static const size_t kMaxChunkBytes = 61; // [0x06][0x02][len][<=61 bytes] = 64 bytes

static uint16_t Crc16CcittFalse(const uint8_t *data, size_t len) {
  uint16_t crc = 0xFFFF;
  for (size_t i = 0; i < len; i++) {
    crc ^= (uint16_t)data[i] << 8;
    for (int b = 0; b < 8; b++) {
      crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
    }
  }
  return crc;
}

static NSString *PhysicalKeyForMatrixIndex(uint8_t idx) {
  switch (idx) {
    case 29: return @"num_div";
    case 30: return @"num_mul";
    case 31: return @"num_minus";
    case 47: return @"num_7";
    case 48: return @"num_8";
    case 49: return @"num_9";
    case 64: return @"num_4";
    case 65: return @"num_5";
    case 66: return @"num_6";
    case 67: return @"num_plus";
    case 82: return @"num_1";
    case 83: return @"num_2";
    case 84: return @"num_3";
    case 94: return @"num_0";
    case 95: return @"num_dot";
    case 96: return @"num_enter";
    default: return nil;
  }
}

static void PostKey(CGKeyCode keyCode, CGEventFlags flags, bool down) {
  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  CGEventRef ev = CGEventCreateKeyboardEvent(src, keyCode, down);
  if (ev) {
    CGEventSetFlags(ev, flags);
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
  }
  if (src) CFRelease(src);
}

@interface CodexMicroBridge : NSObject
@property(nonatomic, assign) IOHIDManagerRef manager;
@property(nonatomic, assign) IOHIDManagerRef configManager;
@property(nonatomic, assign) IOHIDDeviceRef activeDevice;
@property(nonatomic, assign) IOHIDDeviceRef configDevice;
@property(nonatomic, strong) NSObject *deviceLock;
@property(nonatomic, strong) NSMutableData *inputReportBuffer;
@property(nonatomic, strong) NSMutableData *configInputBuffer;
@property(nonatomic, strong) NSMutableData *rxLineBuffer;
@property(nonatomic, strong) NSMutableDictionary *deviceInfo;
@property(nonatomic, strong) NSMutableDictionary *numpadEntries;
@property(nonatomic, assign) uint16_t configRoute;
@property(nonatomic, assign) BOOL configRouteConfirmed;
@property(nonatomic, assign) BOOL codexModeKnown;
@property(nonatomic, assign) BOOL codexModeActive;
@property(nonatomic, assign) int activeLayer;
@property(nonatomic, assign) int baseLayerQueried;
@property(nonatomic, assign) BOOL keymapEmitted;
@property(nonatomic, assign) BOOL screenLocked;
@property(nonatomic, assign) BOOL rawFrameMode;
@property(nonatomic, assign) BOOL probeMode;
@property(nonatomic, assign) BOOL probeKeymapMode;
@property(nonatomic, assign) BOOL shouldStop;
@property(nonatomic, assign) BOOL keyHeld;
@property(nonatomic, assign) CGKeyCode heldKeyCode;
@property(nonatomic, assign) CGEventFlags heldKeyFlags;
@property(nonatomic, strong) dispatch_queue_t hidQueue;
@property(nonatomic, copy) NSString *frontmostApp;
@property(nonatomic, copy) NSString *frontmostBundleId;
@property(nonatomic, copy) NSString *frontmostHost;
@end

static NSString *HostTagForApp(NSRunningApplication *app) {
  if (!app) {
    return @"";
  }
  NSString *bundle = app.bundleIdentifier ? app.bundleIdentifier.lowercaseString : @"";
  NSString *name = app.localizedName ? app.localizedName.lowercaseString : @"";
  if ([bundle isEqualToString:@"com.google.antigravity"] || [name isEqualToString:@"antigravity"]) {
    return @"agy";
  }
  if ([bundle isEqualToString:@"com.stablyai.orca"] || [name isEqualToString:@"orca"]) {
    return @"orca";
  }
  if ([bundle isEqualToString:@"com.openai.codex"] || [name isEqualToString:@"codex"]) {
    return @"codex";
  }
  return @"";
}

static pid_t FindRunningCodexPid(void) {
  static pid_t cachedPid = 0;
  if (cachedPid != 0) {
    NSRunningApplication *cached =
        [NSRunningApplication runningApplicationWithProcessIdentifier:cachedPid];
    if (cached && !cached.terminated &&
        [HostTagForApp(cached) isEqualToString:@"codex"]) {
      return cachedPid;
    }
    cachedPid = 0;
  }
  for (NSRunningApplication *app in [NSWorkspace sharedWorkspace].runningApplications) {
    if (!app.terminated && [HostTagForApp(app) isEqualToString:@"codex"]) {
      cachedPid = app.processIdentifier;
      return cachedPid;
    }
  }
  return 0;
}

static CodexMicroBridge *gBridge = nil;

static void EmitJSON(NSDictionary *dict) {
  @autoreleasepool {
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:dict
                                                   options:0
                                                     error:&err];
    if (!data || err) {
      return;
    }
    NSString *line = [[NSString alloc] initWithData:data
                                           encoding:NSUTF8StringEncoding];
    if (!line) {
      return;
    }
    @synchronized(gBridge) {
      fwrite(line.UTF8String, 1, strlen(line.UTF8String), stdout);
      fputc('\n', stdout);
      fflush(stdout);
    }
  }
}

static NSString *HexFromBytes(const uint8_t *bytes, CFIndex length) {
  NSMutableString *hex = [NSMutableString stringWithCapacity:(NSUInteger)(length * 3)];
  for (CFIndex i = 0; i < length; i++) {
    if (i > 0) {
      [hex appendString:@" "];
    }
    [hex appendFormat:@"%02X", bytes[i]];
  }
  return hex;
}

static NSString *InputMonitoringStatusString(void) {
  if (@available(macOS 10.15, *)) {
    return CGPreflightListenEventAccess() ? @"granted" : @"denied";
  }
  return @"unknown";
}

static NSString *CopyDeviceStringProperty(IOHIDDeviceRef dev, CFStringRef key) {
  if (!dev) {
    return @"";
  }
  CFTypeRef val = IOHIDDeviceGetProperty(dev, key);
  if (!val) {
    return @"";
  }
  if (CFGetTypeID(val) == CFStringGetTypeID()) {
    return (__bridge NSString *)val;
  }
  return [NSString stringWithFormat:@"%@", val];
}

static NSInteger CopyDeviceIntProperty(IOHIDDeviceRef dev, CFStringRef key) {
  if (!dev) {
    return 0;
  }
  CFTypeRef val = IOHIDDeviceGetProperty(dev, key);
  if (!val || CFGetTypeID(val) != CFNumberGetTypeID()) {
    return 0;
  }
  NSInteger out = 0;
  CFNumberGetValue((CFNumberRef)val, kCFNumberNSIntegerType, &out);
  return out;
}

static void HandleInputReport(void *context, IOReturn result, void *sender,
                              IOHIDReportType type, uint32_t reportID,
                              uint8_t *report, CFIndex reportLength);

static void HandleConfigInputReport(void *context, IOReturn result, void *sender,
                                    IOHIDReportType type, uint32_t reportID,
                                    uint8_t *report, CFIndex reportLength);

static void HandleDeviceMatched(void *context, IOReturn result, void *sender,
                                IOHIDDeviceRef device);

static void HandleDeviceRemoved(void *context, IOReturn result, void *sender,
                                IOHIDDeviceRef device);

static void HandleConfigDeviceMatched(void *context, IOReturn result, void *sender,
                                      IOHIDDeviceRef device);

static void HandleConfigDeviceRemoved(void *context, IOReturn result, void *sender,
                                      IOHIDDeviceRef device);

@implementation CodexMicroBridge

- (instancetype)init {
  self = [super init];
  if (self) {
    _inputReportBuffer = [NSMutableData dataWithLength:kReportSize];
    _configInputBuffer = [NSMutableData dataWithLength:kReportSize];
    _rxLineBuffer = [NSMutableData dataWithCapacity:4096];
    _deviceInfo = [NSMutableDictionary dictionary];
    _numpadEntries = [NSMutableDictionary dictionary];
    _configRoute = 0x0001;
    _activeLayer = -1;
    _baseLayerQueried = 0;
    _hidQueue = dispatch_queue_create("com.codexmicro.hid", DISPATCH_QUEUE_SERIAL);
    _deviceLock = [[NSObject alloc] init];
    _frontmostApp = @"";
    _frontmostBundleId = @"";
    _frontmostHost = @"";
  }
  return self;
}

- (void)updateFrontmostApp:(NSRunningApplication *)app emit:(BOOL)shouldEmit {
  NSRunningApplication *target = app ?: [NSWorkspace sharedWorkspace].frontmostApplication;
  NSString *appName = target.localizedName ?: @"";
  NSString *bundleId = target.bundleIdentifier ?: @"";
  NSString *host = HostTagForApp(target);
  self.frontmostApp = appName;
  self.frontmostBundleId = bundleId;
  self.frontmostHost = host;
  if (shouldEmit) {
    EmitJSON(@{
      @"type" : @"frontmost_changed",
      @"app" : appName,
      @"bundleId" : bundleId,
      @"host" : host,
      @"codexPid" : @((long long)FindRunningCodexPid()),
    });
  }
}

- (IOHIDDeviceRef)copyActiveDevice {
  @synchronized(self.deviceLock) {
    if (self.activeDevice != NULL) {
      CFRetain(self.activeDevice);
      return self.activeDevice;
    }
    return NULL;
  }
}

- (IOHIDDeviceRef)copyConfigDevice {
  @synchronized(self.deviceLock) {
    if (self.configDevice != NULL) {
      CFRetain(self.configDevice);
      return self.configDevice;
    }
    return NULL;
  }
}

- (BOOL)hasActiveDevice {
  @synchronized(self.deviceLock) {
    return self.activeDevice != NULL;
  }
}

- (BOOL)hasConfigDevice {
  @synchronized(self.deviceLock) {
    return self.configDevice != NULL;
  }
}

- (void)emitStatus {
  BOOL connected = NO;
  BOOL configConnected = NO;
  @synchronized(self.deviceLock) {
    connected = (self.activeDevice != NULL);
    configConnected = (self.configDevice != NULL);
  }
  NSMutableDictionary *payload = [NSMutableDictionary dictionary];
  payload[@"type"] = @"status";
  payload[@"connected"] = @(connected);
  payload[@"configConnected"] = @(configConnected);
  payload[@"inputMonitoring"] = InputMonitoringStatusString();
  payload[@"accessibility"] = @(AXIsProcessTrusted());
  payload[@"screenLocked"] = @(self.screenLocked);
  payload[@"frontmostApp"] = self.frontmostApp ?: @"";
  payload[@"frontmostBundleId"] = self.frontmostBundleId ?: @"";
  payload[@"frontmostHost"] = self.frontmostHost ?: @"";
  payload[@"codexPid"] = @((long long)FindRunningCodexPid());
  if (connected) {
    payload[@"device"] = [self.deviceInfo copy];
  } else {
    payload[@"device"] = [NSNull null];
  }
  EmitJSON(payload);
}

- (void)attachDevice:(IOHIDDeviceRef)device {
  IOHIDDeviceRef previous = NULL;
  @synchronized(self.deviceLock) {
    if (self.activeDevice == device) {
      return;
    }
    previous = self.activeDevice;
    self.activeDevice = NULL;
  }
  if (previous != NULL) {
    IOHIDDeviceRegisterInputReportCallback(
        previous, (uint8_t *)self.inputReportBuffer.mutableBytes,
        (CFIndex)self.inputReportBuffer.length, NULL, NULL);
    dispatch_async(self.hidQueue, ^{
      IOHIDDeviceClose(previous, kIOHIDOptionsTypeNone);
      CFRelease(previous);
    });
  }

  IOReturn openRet = IOHIDDeviceOpen(device, kIOHIDOptionsTypeNone);
  if (openRet != kIOReturnSuccess) {
    EmitJSON(@{
      @"type" : @"device_error",
      @"stage" : @"open",
      @"code" : @(openRet),
      @"hexCode" : [NSString stringWithFormat:@"0x%08X", (uint32_t)openRet],
      @"inputMonitoring" : InputMonitoringStatusString(),
    });
    return;
  }

  CFRetain(device);
  @synchronized(self.deviceLock) {
    self.activeDevice = device;
  }
  [self.rxLineBuffer setLength:0];

  NSString *product = CopyDeviceStringProperty(device, CFSTR(kIOHIDProductKey));
  NSString *manufacturer = CopyDeviceStringProperty(device, CFSTR(kIOHIDManufacturerKey));
  NSString *transport = CopyDeviceStringProperty(device, CFSTR(kIOHIDTransportKey));
  NSString *serial = CopyDeviceStringProperty(device, CFSTR(kIOHIDSerialNumberKey));
  NSInteger maxIn = CopyDeviceIntProperty(device, CFSTR(kIOHIDMaxInputReportSizeKey));
  NSInteger maxOut = CopyDeviceIntProperty(device, CFSTR(kIOHIDMaxOutputReportSizeKey));
  NSString *lowerProd = [product lowercaseString];
  NSString *deviceKind = ([lowerProd containsString:@"made90"] ||
                          [[manufacturer lowercaseString] containsString:@"melgeek"])
                             ? @"made90"
                             : @"codex_micro";

  self.deviceInfo = [@{
    @"product" : product ?: @"",
    @"manufacturer" : manufacturer ?: @"",
    @"transport" : transport ?: @"",
    @"serial" : serial ?: @"",
    @"vendorId" : @(kTargetVendorID),
    @"productId" : @(kTargetProductID),
    @"usagePage" : @(kTargetUsagePage),
    @"usage" : @(kTargetUsage),
    @"maxInputReportSize" : @(maxIn),
    @"maxOutputReportSize" : @(maxOut),
    @"deviceKind" : deviceKind,
  } mutableCopy];

  memset(self.inputReportBuffer.mutableBytes, 0, kReportSize);
  IOHIDDeviceRegisterInputReportCallback(
      device, (uint8_t *)self.inputReportBuffer.mutableBytes,
      (CFIndex)self.inputReportBuffer.length, HandleInputReport,
      (__bridge void *)self);

  EmitJSON(@{
    @"type" : @"device_connected",
    @"device" : [self.deviceInfo copy],
    @"inputMonitoring" : InputMonitoringStatusString(),
  });
}

- (void)releaseHeldKey {
  if (!self.keyHeld) return;
  self.keyHeld = NO;
  PostKey(self.heldKeyCode, self.heldKeyFlags, false);
}

- (void)detachDevice:(IOHIDDeviceRef)device {
  IOHIDDeviceRef old = NULL;
  @synchronized(self.deviceLock) {
    if (self.activeDevice != device || device == NULL) {
      return;
    }
    old = self.activeDevice;
    self.activeDevice = NULL;
  }
  IOHIDDeviceRegisterInputReportCallback(
      old, (uint8_t *)self.inputReportBuffer.mutableBytes,
      (CFIndex)self.inputReportBuffer.length, NULL, NULL);
  [self.rxLineBuffer setLength:0];
  [self.deviceInfo removeAllObjects];
  EmitJSON(@{@"type" : @"device_disconnected"});
  dispatch_async(self.hidQueue, ^{
    IOHIDDeviceClose(old, kIOHIDOptionsTypeNone);
    CFRelease(old);
  });
}

- (void)attachConfigDevice:(IOHIDDeviceRef)device {
  IOHIDDeviceRef previous = NULL;
  @synchronized(self.deviceLock) {
    if (self.configDevice == device) {
      return;
    }
    previous = self.configDevice;
    self.configDevice = NULL;
  }
  if (previous != NULL) {
    IOHIDDeviceRegisterInputReportCallback(
        previous, (uint8_t *)self.configInputBuffer.mutableBytes,
        (CFIndex)self.configInputBuffer.length, NULL, NULL);
    dispatch_async(self.hidQueue, ^{
      IOHIDDeviceClose(previous, kIOHIDOptionsTypeNone);
      CFRelease(previous);
    });
  }

  IOReturn openRet = IOHIDDeviceOpen(device, kIOHIDOptionsTypeNone);
  if (openRet != kIOReturnSuccess) {
    return;
  }

  CFRetain(device);
  @synchronized(self.deviceLock) {
    self.configDevice = device;
  }
  self.configRoute = 0x0001;
  self.configRouteConfirmed = NO;

  memset(self.configInputBuffer.mutableBytes, 0, kReportSize);
  IOHIDDeviceRegisterInputReportCallback(
      device, (uint8_t *)self.configInputBuffer.mutableBytes,
      (CFIndex)self.configInputBuffer.length, HandleConfigInputReport,
      (__bridge void *)self);

  if (!self.probeMode && !self.probeKeymapMode) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(350 * NSEC_PER_MSEC)),
                   self.hidQueue, ^{
                     [self startMade90KeymapRead];
                   });
  }
}

- (void)detachConfigDevice:(IOHIDDeviceRef)device {
  IOHIDDeviceRef old = NULL;
  @synchronized(self.deviceLock) {
    if (self.configDevice != device || device == NULL) {
      return;
    }
    old = self.configDevice;
    self.configDevice = NULL;
  }
  IOHIDDeviceRegisterInputReportCallback(
      old, (uint8_t *)self.configInputBuffer.mutableBytes,
      (CFIndex)self.configInputBuffer.length, NULL, NULL);
  self.configRouteConfirmed = NO;
  dispatch_async(self.hidQueue, ^{
    IOHIDDeviceClose(old, kIOHIDOptionsTypeNone);
    CFRelease(old);
  });
}

- (BOOL)sendConfigFrameModule:(uint8_t)module
                          cmd:(uint8_t)cmd
                      payload:(const uint8_t *)payload
                    payloadLen:(size_t)payloadLen
                        route:(uint16_t)route {
  if (payloadLen > 56) {
    return NO;
  }
  IOHIDDeviceRef dev = [self copyConfigDevice];
  if (!dev) {
    return NO;
  }
  uint8_t frame[kReportSize];
  memset(frame, 0, sizeof(frame));
  uint16_t crc = Crc16CcittFalse(payload, payloadLen);
  frame[0] = module;
  frame[1] = cmd;
  frame[2] = (uint8_t)(payloadLen & 0xFF);
  frame[3] = (uint8_t)((payloadLen >> 8) & 0xFF);
  frame[4] = (uint8_t)(route & 0xFF);
  frame[5] = (uint8_t)((route >> 8) & 0xFF);
  frame[6] = (uint8_t)(crc & 0xFF);
  frame[7] = (uint8_t)((crc >> 8) & 0xFF);
  if (payload && payloadLen > 0) {
    memcpy(&frame[8], payload, payloadLen);
  }
  IOReturn ret = IOHIDDeviceSetReport(dev, kIOHIDReportTypeOutput, 0,
                                      frame, (CFIndex)sizeof(frame));
  CFRelease(dev);
  return ret == kIOReturnSuccess;
}

- (void)requestNumpadKeymapForLayer:(uint8_t)layer {
  self.baseLayerQueried = (int)layer;
  self.keymapEmitted = NO;
  [self.numpadEntries removeAllObjects];

  const uint8_t ranges[5][2] = {
    {29, 31}, // num_div, num_mul, num_minus
    {47, 49}, // num_7, num_8, num_9
    {64, 67}, // num_4, num_5, num_6, num_plus
    {82, 84}, // num_1, num_2, num_3
    {94, 96}, // num_0, num_dot, num_enter
  };

  for (int i = 0; i < 5; i++) {
    uint8_t startIdx = ranges[i][0];
    uint8_t endIdx = ranges[i][1];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)((i + 1) * 35 * NSEC_PER_MSEC)),
                   self.hidQueue, ^{
                     uint8_t req[4] = {layer, startIdx, endIdx, 0x00};
                     [self sendConfigFrameModule:0x02 cmd:0x83 payload:req payloadLen:4 route:self.configRoute];
                   });
  }
}

- (void)startMade90KeymapRead {
  if (![self hasConfigDevice]) {
    return;
  }
  self.keymapEmitted = NO;
  [self.numpadEntries removeAllObjects];

  // Query Codex mode (01 AE) + active layer (02 81) on current route
  [self sendConfigFrameModule:0x01 cmd:0xAE payload:NULL payloadLen:0 route:self.configRoute];
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(40 * NSEC_PER_MSEC)),
                 self.hidQueue, ^{
                   [self sendConfigFrameModule:0x02 cmd:0x81 payload:NULL payloadLen:0 route:self.configRoute];
                 });

  // If no response on route 0x0001 (e.g. direct wired mode without receiver), retry on route 0x0000
  if (!self.configRouteConfirmed) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(450 * NSEC_PER_MSEC)),
                   self.hidQueue, ^{
                     if (!self.configRouteConfirmed && [self hasConfigDevice] && self.configRoute != 0x0000) {
                       self.configRoute = 0x0000;
                       [self sendConfigFrameModule:0x01 cmd:0xAE payload:NULL payloadLen:0 route:0x0000];
                       dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(40 * NSEC_PER_MSEC)),
                                      self.hidQueue, ^{
                                        [self sendConfigFrameModule:0x02 cmd:0x81 payload:NULL payloadLen:0 route:0x0000];
                                      });
                     }
                   });
  }
}

- (void)processConfigReportBytes:(const uint8_t *)report length:(CFIndex)reportLength {
  if (!report || reportLength < 8) {
    return;
  }
  uint8_t mod = report[0];
  uint8_t cmd = report[1];
  uint16_t plen = (uint16_t)(report[2] | ((uint16_t)report[3] << 8));
  uint16_t route = (uint16_t)(report[4] | ((uint16_t)report[5] << 8));
  if (plen > (CFIndex)(reportLength - 8)) {
    return;
  }
  const uint8_t *payload = report + 8;

  if (mod != 0x08) {
    self.configRoute = route;
    self.configRouteConfirmed = YES;
  }

  // 08 08: async battery push
  if (mod == 0x08 && cmd == 0x08 && plen >= 3) {
    EmitJSON(@{
      @"type" : @"config_battery",
      @"battery" : @(payload[2]),
    });
    return;
  }

  // 01 2E: response to 01 AE (codexMode)
  if (mod == 0x01 && cmd == 0x2E && plen >= 2) {
    self.codexModeKnown = YES;
    self.codexModeActive = (payload[1] != 0);
    if (self.keymapEmitted) {
      EmitJSON(@{
        @"type" : @"made90_codex_mode",
        @"codexMode" : @(self.codexModeActive),
      });
    }
    return;
  }

  // 02 01: response to 02 81 (active layer)
  if (mod == 0x02 && cmd == 0x01 && plen >= 1) {
    self.activeLayer = (int)payload[0];
    uint8_t baseLayer = (uint8_t)(payload[0] & 0xFE); // base layer (0=Win, 2=Mac)
    dispatch_async(self.hidQueue, ^{
      [self requestNumpadKeymapForLayer:baseLayer];
    });
    return;
  }

  // 02 03: response to 02 83 (keymap chunk)
  if (mod == 0x02 && cmd == 0x03 && plen >= 7) {
    uint8_t layer = payload[0];
    uint8_t startIdx = payload[1];
    uint8_t endIdx = payload[2];
    if ((int)layer != self.baseLayerQueried || endIdx < startIdx) {
      return;
    }
    size_t count = (size_t)(endIdx - startIdx + 1);
    if (3 + count * 4 > plen) {
      return;
    }
    for (size_t i = 0; i < count; i++) {
      uint8_t idx = (uint8_t)(startIdx + i);
      NSString *phys = PhysicalKeyForMatrixIndex(idx);
      if (!phys) {
        continue;
      }
      const uint8_t *entry = payload + 3 + i * 4;
      self.numpadEntries[phys] = @{
        @"matrixIndex" : @(idx),
        @"flags" : @(entry[0]),
        @"count" : @(entry[1]),
        @"typeByte" : @(entry[2]),
        @"code" : @(entry[3]),
      };
    }

    if (!self.keymapEmitted && self.numpadEntries.count >= 16) {
      self.keymapEmitted = YES;
      EmitJSON(@{
        @"type" : @"made90_keymap",
        @"route" : @(self.configRoute),
        @"codexMode" : self.codexModeKnown ? @(self.codexModeActive) : [NSNull null],
        @"activeLayer" : @(self.activeLayer),
        @"baseLayer" : @(self.baseLayerQueried),
        @"entries" : [self.numpadEntries copy],
      });
    }
  }
}

- (BOOL)sendJSONRPCObject:(id)obj rawMode:(BOOL)useRaw errorOut:(NSString **)errOut {
  IOHIDDeviceRef dev = [self copyActiveDevice];
  if (!dev) {
    if (errOut) {
      *errOut = @"device_not_connected";
    }
    return NO;
  }
  NSError *jsonErr = nil;
  NSData *jsonData = [NSJSONSerialization dataWithJSONObject:obj options:0 error:&jsonErr];
  if (!jsonData || jsonErr) {
    CFRelease(dev);
    if (errOut) {
      *errOut = jsonErr.localizedDescription ?: @"json_encode_failed";
    }
    return NO;
  }

  NSMutableData *wire = [NSMutableData dataWithData:jsonData];
  [wire appendBytes:"\r\n" length:2];

  const uint8_t *bytes = (const uint8_t *)wire.bytes;
  NSUInteger totalLen = wire.length;
  NSUInteger offset = 0;
  size_t maxPayload = useRaw ? (kReportSize - 1) : kMaxChunkBytes;

  while (offset < totalLen) {
    uint8_t report[kReportSize];
    memset(report, 0, sizeof(report));
    NSUInteger remaining = totalLen - offset;
    NSUInteger chunkLen = remaining > maxPayload ? maxPayload : remaining;

    report[0] = kReportID;
    if (useRaw) {
      memcpy(&report[1], bytes + offset, chunkLen);
    } else {
      report[1] = kFrameMarker;
      report[2] = (uint8_t)chunkLen;
      memcpy(&report[3], bytes + offset, chunkLen);
    }

    IOReturn ret = IOHIDDeviceSetReport(dev, kIOHIDReportTypeOutput,
                                        kReportID, report, (CFIndex)sizeof(report));
    if (ret != kIOReturnSuccess) {
      CFRelease(dev);
      if (errOut) {
        *errOut = [NSString stringWithFormat:@"IOHIDDeviceSetReport failed: 0x%08X", (uint32_t)ret];
      }
      EmitJSON(@{
        @"type" : @"tx_error",
        @"code" : @(ret),
        @"hexCode" : [NSString stringWithFormat:@"0x%08X", (uint32_t)ret],
        @"rawMode" : @(useRaw),
      });
      return NO;
    }
    offset += chunkLen;
    if (offset < totalLen) {
      usleep(2000);
    }
  }
  CFRelease(dev);
  return YES;
}

- (void)processIncomingReportWithID:(uint32_t)reportID
                              bytes:(const uint8_t *)report
                             length:(CFIndex)reportLength {
  if (!report || reportLength <= 0) {
    return;
  }

  NSString *hex = HexFromBytes(report, reportLength);
  CFIndex startOffset = 0;
  if (report[0] == kReportID) {
    startOffset = 1;
  }

  const uint8_t *payload = report + startOffset;
  CFIndex payloadLen = reportLength - startOffset;

  if (payloadLen >= 2 && payload[0] == kFrameMarker) {
    uint8_t frameLen = payload[1];
    CFIndex avail = payloadLen - 2;
    if (frameLen > 0 && frameLen <= avail) {
      [self.rxLineBuffer appendBytes:(payload + 2) length:frameLen];
      [self flushCompleteLinesWithHex:hex];
      return;
    }
  }

  BOOL looksAscii = NO;
  CFIndex validLen = 0;
  for (CFIndex i = 0; i < payloadLen; i++) {
    uint8_t b = payload[i];
    if (b == 0x00) {
      break;
    }
    if (b == '\r' || b == '\n' || (b >= 0x20 && b <= 0x7E)) {
      validLen++;
      if (b == '{' || b == '}' || b == '"') {
        looksAscii = YES;
      }
    } else {
      looksAscii = NO;
      break;
    }
  }

  if (looksAscii && validLen > 0) {
    [self.rxLineBuffer appendBytes:payload length:(NSUInteger)validLen];
    [self flushCompleteLinesWithHex:hex];
    return;
  }

  EmitJSON(@{
    @"type" : @"raw_rx",
    @"reportId" : @(reportID),
    @"len" : @(reportLength),
    @"hex" : hex,
  });
}

- (void)flushCompleteLinesWithHex:(NSString *)lastHex {
  while (self.rxLineBuffer.length > 0) {
    const uint8_t *bytes = (const uint8_t *)self.rxLineBuffer.bytes;
    NSUInteger len = self.rxLineBuffer.length;
    NSRange nlRange = NSMakeRange(NSNotFound, 0);
    for (NSUInteger i = 0; i < len; i++) {
      if (bytes[i] == '\n') {
        nlRange = NSMakeRange(i, 1);
        break;
      }
    }

    NSData *candidate = nil;
    if (nlRange.location != NSNotFound) {
      candidate = [self.rxLineBuffer subdataWithRange:NSMakeRange(0, nlRange.location)];
      [self.rxLineBuffer replaceBytesInRange:NSMakeRange(0, nlRange.location + 1)
                                   withBytes:NULL
                                      length:0];
    } else {
      NSError *tryErr = nil;
      id parsedDirect = [NSJSONSerialization JSONObjectWithData:self.rxLineBuffer
                                                        options:0
                                                          error:&tryErr];
      if (parsedDirect && !tryErr) {
        candidate = [self.rxLineBuffer copy];
        [self.rxLineBuffer setLength:0];
      } else {
        if (self.rxLineBuffer.length > 8192) {
          [self.rxLineBuffer setLength:0];
        }
        break;
      }
    }

    NSString *text = [[NSString alloc] initWithData:candidate
                                           encoding:NSUTF8StringEncoding];
    if (!text) {
      continue;
    }
    NSString *trimmed = [text stringByTrimmingCharactersInSet:
                                  [NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (trimmed.length == 0) {
      continue;
    }

    NSError *jsonErr = nil;
    id parsed = [NSJSONSerialization
        JSONObjectWithData:[trimmed dataUsingEncoding:NSUTF8StringEncoding]
                   options:0
                     error:&jsonErr];
    if (parsed && !jsonErr) {
      EmitJSON(@{
        @"type" : @"rpc_rx",
        @"json" : parsed,
        @"raw" : trimmed,
        @"hex" : lastHex ?: @"",
      });
    } else {
      EmitJSON(@{
        @"type" : @"text_rx",
        @"raw" : trimmed,
        @"hex" : lastHex ?: @"",
      });
    }
  }
}

- (void)handleCommand:(NSDictionary *)cmd {
  NSString *action = cmd[@"cmd"];
  if (![action isKindOfClass:[NSString class]]) {
    return;
  }

  if ([action isEqualToString:@"status"]) {
    [self emitStatus];
    return;
  }

  if ([action isEqualToString:@"read_made90_keymap"]) {
    dispatch_async(self.hidQueue, ^{
      [self startMade90KeymapRead];
    });
    return;
  }

  if ([action isEqualToString:@"send_rpc"]) {
    id jsonObj = cmd[@"json"];
    if (!jsonObj) {
      return;
    }
    BOOL useRaw = [cmd[@"rawMode"] boolValue] || self.rawFrameMode;
    dispatch_async(self.hidQueue, ^{
      NSString *errStr = nil;
      BOOL ok = [self sendJSONRPCObject:jsonObj rawMode:useRaw errorOut:&errStr];
      if (!ok && errStr) {
        EmitJSON(@{@"type" : @"cmd_error", @"cmd" : @"send_rpc", @"error" : errStr});
      }
    });
    return;
  }

  if ([action isEqualToString:@"activate_app"]) {
    NSString *rawName = [cmd[@"name"] isKindOfClass:[NSString class]] ? cmd[@"name"] : @"Antigravity";
    NSString *name = [rawName stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (name.length == 0 || [name hasPrefix:@"-"] ||
        [name rangeOfCharacterFromSet:[NSCharacterSet controlCharacterSet]].location != NSNotFound) {
      EmitJSON(@{@"type" : @"cmd_error", @"cmd" : @"activate_app", @"error" : @"invalid_app_name"});
      return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
      NSRunningApplication *front = [NSWorkspace sharedWorkspace].frontmostApplication;
      if (front && ([front.localizedName isEqualToString:name] ||
                    [front.bundleIdentifier.lowercaseString containsString:name.lowercaseString])) {
        return;
      }
      NSURL *targetURL = nil;
      static pid_t cachedTargetPid = 0;
      static NSString *cachedTargetName = nil;
      NSRunningApplication *target = nil;
      if (cachedTargetPid != 0 && [cachedTargetName isEqualToString:name]) {
        NSRunningApplication *cached =
            [NSRunningApplication runningApplicationWithProcessIdentifier:cachedTargetPid];
        if (cached && !cached.terminated &&
            ([cached.localizedName isEqualToString:name] ||
             [cached.bundleIdentifier.lowercaseString containsString:name.lowercaseString])) {
          target = cached;
        } else {
          cachedTargetPid = 0;
        }
      }
      if (!target) {
        for (NSRunningApplication *app in [NSWorkspace sharedWorkspace].runningApplications) {
          if ([app.localizedName isEqualToString:name] ||
              [app.bundleIdentifier.lowercaseString containsString:name.lowercaseString]) {
            target = app;
            cachedTargetPid = app.processIdentifier;
            cachedTargetName = name;
            break;
          }
        }
      }
      targetURL = target.bundleURL;
      if (targetURL) {
        NSWorkspaceOpenConfiguration *cfg = [NSWorkspaceOpenConfiguration configuration];
        cfg.activates = YES;
        [[NSWorkspace sharedWorkspace] openApplicationAtURL:targetURL
                                              configuration:cfg
                                          completionHandler:^(__unused NSRunningApplication *opened, NSError *openErr) {
          if (openErr) {
            NSTask *task = [[NSTask alloc] init];
            task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/open"];
            task.arguments = @[ @"-a", name ];
            [task launchAndReturnError:nil];
          }
        }];
      } else {
        NSTask *task = [[NSTask alloc] init];
        task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/open"];
        task.arguments = @[ @"-a", name ];
        [task launchAndReturnError:nil];
      }
    });
    return;
  }

  if ([action isEqualToString:@"keystroke"] || [action isEqualToString:@"release_key"]) {
    NSNumber *keyCodeNum = cmd[@"keyCode"];
    if (![keyCodeNum isKindOfClass:[NSNumber class]]) {
      return;
    }
    CGKeyCode keyCode = (CGKeyCode)[keyCodeNum unsignedShortValue];
    NSArray *flags = [cmd[@"flags"] isKindOfClass:[NSArray class]] ? cmd[@"flags"] : @[];
    CGEventFlags cgFlags = 0;
    for (id flag in flags) {
      if (![flag isKindOfClass:[NSString class]]) {
        continue;
      }
      NSString *f = [(NSString *)flag lowercaseString];
      if ([f isEqualToString:@"cmd"] || [f isEqualToString:@"command"]) {
        cgFlags |= kCGEventFlagMaskCommand;
      } else if ([f isEqualToString:@"shift"]) {
        cgFlags |= kCGEventFlagMaskShift;
      } else if ([f isEqualToString:@"alt"] || [f isEqualToString:@"option"]) {
        cgFlags |= kCGEventFlagMaskAlternate;
      } else if ([f isEqualToString:@"ctrl"] || [f isEqualToString:@"control"]) {
        cgFlags |= kCGEventFlagMaskControl;
      } else if ([f isEqualToString:@"fn"]) {
        cgFlags |= kCGEventFlagMaskSecondaryFn;
      }
    }

    if ([action isEqualToString:@"release_key"]) {
      dispatch_async(dispatch_get_main_queue(), ^{
        PostKey(keyCode, cgFlags, false);
        self.keyHeld = NO;
      });
      return;
    }
    if ([cmd[@"hold"] isEqual:@YES]) {
      dispatch_async(dispatch_get_main_queue(), ^{
        [self releaseHeldKey];
        self.keyHeld = YES;
        self.heldKeyCode = keyCode;
        self.heldKeyFlags = cgFlags;
        PostKey(keyCode, cgFlags, true);
      });
      return;
    }

    dispatch_async(dispatch_get_main_queue(), ^{
      CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
      CGEventRef down = CGEventCreateKeyboardEvent(src, keyCode, true);
      CGEventRef up = CGEventCreateKeyboardEvent(src, keyCode, false);
      if (down && up) {
        CGEventSetFlags(down, cgFlags);
        CGEventSetFlags(up, cgFlags);
        CGEventPost(kCGHIDEventTap, down);
        CGEventPost(kCGHIDEventTap, up);
      }
      if (down) CFRelease(down);
      if (up) CFRelease(up);
      if (src) CFRelease(src);
    });
    return;
  }

  if ([action isEqualToString:@"scroll"]) {
    int32_t dy = [cmd[@"deltaY"] isKindOfClass:[NSNumber class]] ? [cmd[@"deltaY"] intValue] : 0;
    int32_t dx = [cmd[@"deltaX"] isKindOfClass:[NSNumber class]] ? [cmd[@"deltaX"] intValue] : 0;
    dispatch_async(dispatch_get_main_queue(), ^{
      CGEventRef ev = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitLine, 2, dy, dx);
      if (ev) {
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
      }
    });
    return;
  }

  if ([action isEqualToString:@"paste_text"]) {
    NSString *text = [cmd[@"text"] isKindOfClass:[NSString class]] ? cmd[@"text"] : @"";
    BOOL submit = [cmd[@"submit"] boolValue];
    dispatch_async(dispatch_get_main_queue(), ^{
      NSPasteboard *pb = [NSPasteboard generalPasteboard];
      NSPasteboardType concealedType = @"org.nspasteboard.ConcealedType";
      NSPasteboardType transientType = @"org.nspasteboard.TransientType";
      NSPasteboardType autoGeneratedType = @"org.nspasteboard.AutoGeneratedType";
      NSArray<NSPasteboardType> *pbTypes = [pb types];
      BOOL isConcealed = [pbTypes containsObject:concealedType];
      // Do not read or re-write concealed clipboard secrets back into clipboard history.
      NSString *prev = isConcealed ? nil : [pb stringForType:NSPasteboardTypeString];

      NSPasteboardItem *injectedItem = [[NSPasteboardItem alloc] init];
      [injectedItem setString:text forType:NSPasteboardTypeString];
      [injectedItem setData:[NSData data] forType:transientType];
      [injectedItem setData:[NSData data] forType:autoGeneratedType];
      [pb clearContents];
      [pb writeObjects:@[ injectedItem ]];
      NSInteger injectedChangeCount = [pb changeCount];

      CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
      CGEventRef down = CGEventCreateKeyboardEvent(src, 9, true);
      CGEventRef up = CGEventCreateKeyboardEvent(src, 9, false);
      if (down && up) {
        CGEventSetFlags(down, kCGEventFlagMaskCommand);
        CGEventSetFlags(up, kCGEventFlagMaskCommand);
        CGEventPost(kCGHIDEventTap, down);
        CGEventPost(kCGHIDEventTap, up);
      }
      if (down) CFRelease(down);
      if (up) CFRelease(up);

      if (submit) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(140 * NSEC_PER_MSEC)),
                       dispatch_get_main_queue(), ^{
                         CGEventRef retDown = CGEventCreateKeyboardEvent(src, 36, true);
                         CGEventRef retUp = CGEventCreateKeyboardEvent(src, 36, false);
                         if (retDown && retUp) {
                           CGEventPost(kCGHIDEventTap, retDown);
                           CGEventPost(kCGHIDEventTap, retUp);
                         }
                         if (retDown) CFRelease(retDown);
                         if (retUp) CFRelease(retUp);
                         if (src) CFRelease(src);
                       });
      } else if (src) {
        CFRelease(src);
      }

      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(420 * NSEC_PER_MSEC)),
                     dispatch_get_main_queue(), ^{
                       NSPasteboard *restorePb = [NSPasteboard generalPasteboard];
                       if ([restorePb changeCount] != injectedChangeCount) {
                         return;
                       }
                       [restorePb clearContents];
                       if (prev) {
                         NSPasteboardItem *restoreItem = [[NSPasteboardItem alloc] init];
                         [restoreItem setString:prev forType:NSPasteboardTypeString];
                         [restoreItem setData:[NSData data] forType:transientType];
                         [restorePb writeObjects:@[ restoreItem ]];
                       }
                     });
    });
    return;
  }
}

@end

static void HandleInputReport(void *context, IOReturn result, void *sender,
                              IOHIDReportType type, uint32_t reportID,
                              uint8_t *report, CFIndex reportLength) {
  (void)result;
  (void)sender;
  (void)type;
  CodexMicroBridge *bridge = (__bridge CodexMicroBridge *)context;
  if (bridge) {
    [bridge processIncomingReportWithID:reportID bytes:report length:reportLength];
  }
}

static void HandleConfigInputReport(void *context, IOReturn result, void *sender,
                                    IOHIDReportType type, uint32_t reportID,
                                    uint8_t *report, CFIndex reportLength) {
  (void)result;
  (void)sender;
  (void)type;
  (void)reportID;
  CodexMicroBridge *bridge = (__bridge CodexMicroBridge *)context;
  if (bridge) {
    [bridge processConfigReportBytes:report length:reportLength];
  }
}

static void HandleDeviceMatched(void *context, IOReturn result, void *sender,
                                IOHIDDeviceRef device) {
  (void)result;
  (void)sender;
  CodexMicroBridge *bridge = (__bridge CodexMicroBridge *)context;
  if (bridge) [bridge attachDevice:device];
}

static void HandleDeviceRemoved(void *context, IOReturn result, void *sender,
                                IOHIDDeviceRef device) {
  (void)result;
  (void)sender;
  CodexMicroBridge *bridge = (__bridge CodexMicroBridge *)context;
  if (bridge) [bridge detachDevice:device];
}

static void HandleConfigDeviceMatched(void *context, IOReturn result, void *sender,
                                      IOHIDDeviceRef device) {
  (void)result;
  (void)sender;
  CodexMicroBridge *bridge = (__bridge CodexMicroBridge *)context;
  if (bridge) [bridge attachConfigDevice:device];
}

static void HandleConfigDeviceRemoved(void *context, IOReturn result, void *sender,
                                      IOHIDDeviceRef device) {
  (void)result;
  (void)sender;
  CodexMicroBridge *bridge = (__bridge CodexMicroBridge *)context;
  if (bridge) [bridge detachConfigDevice:device];
}

static void StartStdinReader(CodexMicroBridge *bridge) {
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    char *line = NULL;
    size_t cap = 0;
    ssize_t nread = 0;
    while ((nread = getline(&line, &cap, stdin)) > 0) {
      @autoreleasepool {
        NSData *data = [NSData dataWithBytes:line length:(NSUInteger)nread];
        NSError *err = nil;
        id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:&err];
        if ([obj isKindOfClass:[NSDictionary class]] && !err) {
          [bridge handleCommand:(NSDictionary *)obj];
        }
      }
    }
    free(line);
    bridge.shouldStop = YES;
    CFRunLoopStop(CFRunLoopGetMain());
  });
}

static void RunProbeSequence(CodexMicroBridge *bridge) {
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(250 * NSEC_PER_MSEC)),
                 dispatch_get_main_queue(), ^{
                   [bridge emitStatus];
                   if (![bridge hasActiveDevice]) {
                     EmitJSON(@{@"type" : @"probe_done", @"reason" : @"no_matching_device"});
                     bridge.shouldStop = YES;
                     CFRunLoopStop(CFRunLoopGetMain());
                     return;
                   }

                   NSArray *probes = @[
                     @{@"id" : @1, @"method" : @"sys.version"},
                     @{@"id" : @2, @"method" : @"device.status"},
                     @{
                       @"id" : @3,
                       @"method" : @"v.oai.thstatus",
                       @"params" : @[ @{@"id" : @0, @"c" : @3899638, @"b" : @0.5, @"e" : @1, @"s" : @0.5, @"sk" : @0, @"sa" : @0} ]
                     }
                   ];

                   __block NSUInteger idx = 0;
                   for (NSDictionary *req in probes) {
                     double delay = 0.15 * (++idx);
                     dispatch_after(
                         dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delay * NSEC_PER_SEC)),
                         bridge.hidQueue, ^{
                           NSString *errStr = nil;
                           BOOL ok = [bridge sendJSONRPCObject:req rawMode:NO errorOut:&errStr];
                           EmitJSON(@{
                             @"type" : @"probe_tx",
                             @"ok" : @(ok),
                             @"req" : req,
                             @"error" : errStr ?: [NSNull null]
                           });
                         });
                   }

                   dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1800 * NSEC_PER_MSEC)),
                                  bridge.hidQueue, ^{
                                    NSString *errStr = nil;
                                    [bridge sendJSONRPCObject:@{
                                      @"id" : @4,
                                      @"method" : @"v.oai.thstatus",
                                      @"params" : @[ @{@"id" : @0, @"c" : @0, @"b" : @0.0, @"e" : @0, @"s" : @0.5, @"sk" : @0, @"sa" : @0} ]
                                    }
                                                       rawMode:NO
                                                      errorOut:&errStr];
                                  });

                   dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2400 * NSEC_PER_MSEC)),
                                  dispatch_get_main_queue(), ^{
                                    EmitJSON(@{@"type" : @"probe_done"});
                                    bridge.shouldStop = YES;
                                    CFRunLoopStop(CFRunLoopGetMain());
                                  });
                 });
}

static void RunProbeKeymapSequence(CodexMicroBridge *bridge) {
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(250 * NSEC_PER_MSEC)),
                 dispatch_get_main_queue(), ^{
                   [bridge emitStatus];
                   if (![bridge hasConfigDevice]) {
                     EmitJSON(@{@"type" : @"probe_keymap_done", @"reason" : @"no_0xff60_device"});
                     bridge.shouldStop = YES;
                     CFRunLoopStop(CFRunLoopGetMain());
                     return;
                   }
                   dispatch_async(bridge.hidQueue, ^{
                     [bridge startMade90KeymapRead];
                   });
                   dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2200 * NSEC_PER_MSEC)),
                                  dispatch_get_main_queue(), ^{
                                    EmitJSON(@{@"type" : @"probe_keymap_done", @"count" : @(bridge.numpadEntries.count)});
                                    bridge.shouldStop = YES;
                                    CFRunLoopStop(CFRunLoopGetMain());
                                  });
                 });
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    gBridge = [[CodexMicroBridge alloc] init];

    // Stop through the main loop, so a held key is released before the helper exits.
    static dispatch_source_t stopSignals[3];
    const int stopSignalNumbers[] = {SIGTERM, SIGINT, SIGHUP};
    for (int i = 0; i < 3; i++) {
      signal(stopSignalNumbers[i], SIG_IGN);
      stopSignals[i] = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, (uintptr_t)stopSignalNumbers[i], 0,
                                              dispatch_get_main_queue());
      dispatch_source_set_event_handler(stopSignals[i], ^{
        gBridge.shouldStop = YES;
        CFRunLoopStop(CFRunLoopGetMain());
      });
      dispatch_resume(stopSignals[i]);
    }

    for (int i = 1; i < argc; i++) {
      if (strcmp(argv[i], "--probe") == 0) {
        gBridge.probeMode = YES;
      } else if (strcmp(argv[i], "--probe-keymap") == 0) {
        gBridge.probeKeymapMode = YES;
      } else if (strcmp(argv[i], "--raw-frame") == 0) {
        gBridge.rawFrameMode = YES;
      }
    }

    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];

    [gBridge updateFrontmostApp:[NSWorkspace sharedWorkspace].frontmostApplication emit:NO];
    [[[NSWorkspace sharedWorkspace] notificationCenter]
        addObserverForName:NSWorkspaceDidActivateApplicationNotification
                    object:nil
                     queue:[NSOperationQueue mainQueue]
                usingBlock:^(NSNotification *note) {
                  NSRunningApplication *app = note.userInfo[NSWorkspaceApplicationKey];
                  [gBridge updateFrontmostApp:app emit:YES];
                }];
    [[[NSWorkspace sharedWorkspace] notificationCenter]
        addObserverForName:NSWorkspaceDidTerminateApplicationNotification
                    object:nil
                     queue:[NSOperationQueue mainQueue]
                usingBlock:^(NSNotification *note) {
                  NSRunningApplication *app = note.userInfo[NSWorkspaceApplicationKey];
                  if ([HostTagForApp(app) isEqualToString:@"codex"]) {
                    EmitJSON(@{
                      @"type" : @"codex_terminated",
                      @"codexPid" : @((long long)FindRunningCodexPid()),
                    });
                  }
                }];

    NSDistributedNotificationCenter *dnc = [NSDistributedNotificationCenter defaultCenter];
    [dnc addObserverForName:@"com.apple.screenIsLocked"
                     object:nil
                      queue:[NSOperationQueue mainQueue]
                 usingBlock:^(__unused NSNotification *note) {
                   gBridge.screenLocked = YES;
                   EmitJSON(@{@"type" : @"screen_lock", @"locked" : @YES});
                 }];
    [dnc addObserverForName:@"com.apple.screenIsUnlocked"
                     object:nil
                      queue:[NSOperationQueue mainQueue]
                 usingBlock:^(__unused NSNotification *note) {
                   gBridge.screenLocked = NO;
                   EmitJSON(@{@"type" : @"screen_lock", @"locked" : @NO});
                 }];

    IOHIDManagerRef mgr = IOHIDManagerCreate(kCFAllocatorDefault, kIOHIDOptionsTypeNone);
    gBridge.manager = mgr;
    IOHIDManagerSetDeviceMatching(mgr, (__bridge CFDictionaryRef)@{
      @kIOHIDVendorIDKey : @(kTargetVendorID),
      @kIOHIDProductIDKey : @(kTargetProductID),
      @kIOHIDDeviceUsagePageKey : @(kTargetUsagePage),
      @kIOHIDDeviceUsageKey : @(kTargetUsage),
    });
    IOHIDManagerRegisterDeviceMatchingCallback(mgr, HandleDeviceMatched, (__bridge void *)gBridge);
    IOHIDManagerRegisterDeviceRemovalCallback(mgr, HandleDeviceRemoved, (__bridge void *)gBridge);
    IOHIDManagerScheduleWithRunLoop(mgr, CFRunLoopGetMain(), kCFRunLoopDefaultMode);

    IOReturn mgrRet = IOHIDManagerOpen(mgr, kIOHIDOptionsTypeNone);
    if (mgrRet != kIOReturnSuccess) {
      EmitJSON(@{
        @"type" : @"manager_error",
        @"code" : @(mgrRet),
        @"hexCode" : [NSString stringWithFormat:@"0x%08X", (uint32_t)mgrRet],
        @"inputMonitoring" : InputMonitoringStatusString(),
      });
    }

    IOHIDManagerRef cfgMgr = IOHIDManagerCreate(kCFAllocatorDefault, kIOHIDOptionsTypeNone);
    gBridge.configManager = cfgMgr;
    IOHIDManagerSetDeviceMatching(cfgMgr, (__bridge CFDictionaryRef)@{
      @kIOHIDVendorIDKey : @(kTargetVendorID),
      @kIOHIDProductIDKey : @(kTargetProductID),
      @kIOHIDDeviceUsagePageKey : @(kConfigUsagePage),
      @kIOHIDDeviceUsageKey : @(kConfigUsage),
    });
    IOHIDManagerRegisterDeviceMatchingCallback(cfgMgr, HandleConfigDeviceMatched, (__bridge void *)gBridge);
    IOHIDManagerRegisterDeviceRemovalCallback(cfgMgr, HandleConfigDeviceRemoved, (__bridge void *)gBridge);
    IOHIDManagerScheduleWithRunLoop(cfgMgr, CFRunLoopGetMain(), kCFRunLoopDefaultMode);
    IOHIDManagerOpen(cfgMgr, kIOHIDOptionsTypeNone);

    if (gBridge.probeMode) {
      RunProbeSequence(gBridge);
    } else if (gBridge.probeKeymapMode) {
      RunProbeKeymapSequence(gBridge);
    } else {
      [gBridge emitStatus];
      StartStdinReader(gBridge);
    }

    while (!gBridge.shouldStop) {
      @autoreleasepool {
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.5, true);
      }
    }

    if (gBridge.keyHeld) {
      [gBridge releaseHeldKey];
      usleep(50000);  // The window server can drop an event whose sender exits at once.
    }

    IOHIDDeviceRef remainingActive = [gBridge copyActiveDevice];
    if (remainingActive) {
      [gBridge detachDevice:remainingActive];
      CFRelease(remainingActive);
    }
    IOHIDDeviceRef remainingConfig = [gBridge copyConfigDevice];
    if (remainingConfig) {
      [gBridge detachConfigDevice:remainingConfig];
      CFRelease(remainingConfig);
    }
    dispatch_sync(gBridge.hidQueue, ^{});
    IOHIDManagerUnscheduleFromRunLoop(mgr, CFRunLoopGetMain(), kCFRunLoopDefaultMode);
    IOHIDManagerClose(mgr, kIOHIDOptionsTypeNone);
    CFRelease(mgr);
    IOHIDManagerUnscheduleFromRunLoop(cfgMgr, CFRunLoopGetMain(), kCFRunLoopDefaultMode);
    IOHIDManagerClose(cfgMgr, kIOHIDOptionsTypeNone);
    CFRelease(cfgMgr);
  }
  return 0;
}
