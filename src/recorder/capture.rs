//! Window capture the way OBS and Medal do it: Windows Graphics Capture of the
//! game's window, or, as a fallback, DXGI Desktop Duplication of the monitor it
//! is on (cropped to the window). Frames stay on the GPU as Direct3D 11
//! textures. Nothing here opens, reads or draws on the game process: Windows
//! composes the window and hands the picture over. The mouse pointer is the
//! Windows pointer: Windows draws it into a window capture, and for a screen
//! capture it is drawn on our own copy of the picture.

use windows::core::{Interface, Result, HSTRING, PCWSTR};
use windows::Graphics::Capture::{Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{E_FAIL, HMODULE, HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_UNKNOWN};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Multithread, ID3D11Texture2D, D3D11_BIND_RENDER_TARGET,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_RESOURCE_MISC_GDI_COMPATIBLE, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter, IDXGIDevice, IDXGIFactory1, IDXGIOutput1, IDXGIOutputDuplication, IDXGIResource, IDXGISurface1,
    DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
};
use windows::Win32::Graphics::Gdi::{ClientToScreen, DeleteObject, GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
use windows::Win32::System::WinRT::Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
pub use windows::Win32::Foundation::HWND as WindowHandle;
use windows::Win32::UI::WindowsAndMessaging::{
    DrawIconEx, EnumWindows, FindWindowW, GetClassNameW, GetClientRect, GetCursorInfo, GetIconInfo, GetWindowTextW, GetWindowThreadProcessId,
    IsIconic, IsWindow, IsWindowVisible, CURSORINFO, CURSOR_SHOWING, DI_NORMAL, HCURSOR, HICON, ICONINFO,
};

/// The League game window's class (the client uses another one).
pub const GAME_WINDOW_CLASS: &str = "RiotWindowClass";
/// The League client's window class (lobby, champ select). The Riot Client
/// uses its own windows; the client's main window has the title below.
pub const CLIENT_WINDOW_CLASS: &str = "RCLIENT";
const CLIENT_WINDOW_TITLE: &str = "League of Legends";

fn fail() -> windows::core::Error {
    windows::core::Error::from(E_FAIL)
}

/// One Direct3D 11 device shared by capture, colour conversion and the encoder.
pub struct Gpu {
    pub device: ID3D11Device,
    pub context: ID3D11DeviceContext,
    adapter: Option<IDXGIAdapter>,
}

impl Gpu {
    /// A device on the GPU that drives the window's monitor (laptops with two
    /// GPUs: no copy between them), or the default GPU.
    pub fn for_window(window: Option<HWND>) -> Result<Self> {
        let adapter = window.and_then(adapter_for_window);
        let mut device = None;
        let mut context = None;
        unsafe {
            D3D11CreateDevice(
                adapter.as_ref(),
                if adapter.is_some() { D3D_DRIVER_TYPE_UNKNOWN } else { D3D_DRIVER_TYPE_HARDWARE },
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )?;
        }
        let device = device.ok_or_else(fail)?;
        let context = context.ok_or_else(fail)?;
        // Media Foundation's encoders use the device from their own threads.
        if let Ok(multithread) = context.cast::<ID3D11Multithread>() {
            unsafe {
                let _ = multithread.SetMultithreadProtected(true);
            }
        }
        Ok(Self { device, context, adapter })
    }

    pub fn new() -> Result<Self> {
        Self::for_window(None)
    }

    fn winrt_device(&self) -> Result<IDirect3DDevice> {
        let dxgi: IDXGIDevice = self.device.cast()?;
        unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? }.cast()
    }
}

fn adapter_for_window(window: HWND) -> Option<IDXGIAdapter> {
    let monitor = unsafe { MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST) };
    let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }.ok()?;
    for index in 0..16 {
        let adapter = unsafe { factory.EnumAdapters1(index) }.ok()?;
        for output in 0..16 {
            let Ok(output) = (unsafe { adapter.EnumOutputs(output) }) else { break };
            if unsafe { output.GetDesc() }.is_ok_and(|desc| desc.Monitor == monitor) {
                return adapter.cast().ok();
            }
        }
    }
    None
}

enum Hold {
    Window(#[allow(dead_code)] Direct3D11CaptureFrame),
    Screen(IDXGIOutputDuplication),
    /// Our own copy of the screen (with the mouse pointer drawn on it).
    Copy,
}

/// A captured picture: the texture is valid until this value is dropped.
pub struct Frame {
    _hold: Hold,
    pub texture: ID3D11Texture2D,
    /// The game's picture inside the texture.
    pub region: RECT,
}

impl Drop for Frame {
    fn drop(&mut self) {
        if let Hold::Screen(duplication) = &self._hold {
            unsafe {
                let _ = duplication.ReleaseFrame();
            }
        }
    }
}

pub struct WindowCapture {
    hwnd: HWND,
    device: IDirect3DDevice,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    size: SizeInt32,
}

const FORMAT: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;
const BUFFERS: i32 = 2;

impl WindowCapture {
    pub fn new(gpu: &Gpu, hwnd: HWND, cursor: bool) -> Result<Self> {
        let interop = windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
        let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(hwnd)? };
        let size = item.Size()?;
        let device = gpu.winrt_device()?;
        // Free-threaded: frames are picked up from the recording thread, no message loop needed.
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&device, FORMAT, BUFFERS, size)?;
        let session = pool.CreateCaptureSession(&item)?;
        // Windows 11 lets apps drop the yellow frame; Windows 10 refuses (ignored).
        let _ = session.SetIsBorderRequired(false);
        // Windows draws the mouse pointer into the picture while it is over the window.
        let _ = session.SetIsCursorCaptureEnabled(cursor);
        session.StartCapture()?;
        Ok(Self { hwnd, device, pool, session, size })
    }

    pub fn size(&self) -> (u32, u32) {
        (self.size.Width.max(0) as u32, self.size.Height.max(0) as u32)
    }

    /// The newest frame since the last call, older ones are dropped.
    /// `None` when the picture did not change.
    pub fn latest(&mut self) -> Result<Option<Frame>> {
        let mut newest = None;
        while let Ok(frame) = self.pool.TryGetNextFrame() {
            newest = Some(frame);
        }
        let Some(frame) = newest else { return Ok(None) };
        let content = frame.ContentSize()?;
        if content.Width != self.size.Width || content.Height != self.size.Height {
            // The window was resized: buffers follow it, this frame is skipped.
            if content.Width > 0 && content.Height > 0 {
                self.size = content;
                self.pool.Recreate(&self.device, FORMAT, BUFFERS, content)?;
            }
            return Ok(None);
        }
        let access: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
        let texture: ID3D11Texture2D = unsafe { access.GetInterface()? };
        Ok(Some(Frame {
            _hold: Hold::Window(frame),
            texture,
            region: RECT { left: 0, top: 0, right: content.Width, bottom: content.Height },
        }))
    }
}

impl Drop for WindowCapture {
    fn drop(&mut self) {
        let _ = self.session.Close();
        let _ = self.pool.Close();
        let _ = self.hwnd;
    }
}

/// Draws the Windows mouse pointer on a copy of the screen picture: Desktop
/// Duplication hands the screen over without it. Windows is asked where the
/// pointer is and which one it is, and draws it itself (`DrawIconEx`).
struct Pointer {
    context: ID3D11DeviceContext,
    copy: Option<ID3D11Texture2D>,
    size: (u32, u32),
    /// The pointer's handle and its hot spot (the pixel that points).
    shape: Option<(isize, POINT)>,
}

impl Pointer {
    fn new(device: &ID3D11Device) -> Option<Self> {
        let context = unsafe { device.GetImmediateContext() }.ok()?;
        Some(Self { context, copy: None, size: (0, 0), shape: None })
    }

    fn hot_spot(&mut self, cursor: HCURSOR) -> POINT {
        let key = cursor.0 as isize;
        if let Some((known, spot)) = self.shape {
            if known == key {
                return spot;
            }
        }
        let mut info = ICONINFO::default();
        let mut spot = POINT::default();
        if unsafe { GetIconInfo(HICON(cursor.0), &mut info) }.is_ok() {
            spot = POINT { x: info.xHotspot as i32, y: info.yHotspot as i32 };
            // GetIconInfo hands out copies of the bitmaps: they are ours to free.
            unsafe {
                if !info.hbmMask.is_invalid() {
                    let _ = DeleteObject(info.hbmMask.into());
                }
                if !info.hbmColor.is_invalid() {
                    let _ = DeleteObject(info.hbmColor.into());
                }
            }
        }
        self.shape = Some((key, spot));
        spot
    }

    /// A copy of `screen` with the pointer on it; `None` when the screen's
    /// format cannot be drawn on (HDR): the caller then uses the screen as it is.
    fn draw(&mut self, device: &ID3D11Device, screen: &ID3D11Texture2D, origin: POINT) -> Option<ID3D11Texture2D> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { screen.GetDesc(&mut desc) };
        if desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM {
            return None;
        }
        if self.copy.is_none() || self.size != (desc.Width, desc.Height) {
            let own = D3D11_TEXTURE2D_DESC {
                Width: desc.Width,
                Height: desc.Height,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                CPUAccessFlags: 0,
                MiscFlags: D3D11_RESOURCE_MISC_GDI_COMPATIBLE.0 as u32,
            };
            let mut texture = None;
            unsafe { device.CreateTexture2D(&own, None, Some(&mut texture)) }.ok()?;
            self.copy = texture;
            self.size = (desc.Width, desc.Height);
        }
        let copy = self.copy.clone()?;
        unsafe { self.context.CopyResource(&copy, screen) };
        let mut info = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
        let shown = unsafe { GetCursorInfo(&mut info) }.is_ok() && info.flags.0 & CURSOR_SHOWING.0 != 0 && !info.hCursor.is_invalid();
        if shown {
            let spot = self.hot_spot(info.hCursor);
            if let Ok(surface) = copy.cast::<IDXGISurface1>() {
                if let Ok(dc) = unsafe { surface.GetDC(false) } {
                    unsafe {
                        let x = info.ptScreenPos.x - origin.x - spot.x;
                        let y = info.ptScreenPos.y - origin.y - spot.y;
                        let _ = DrawIconEx(dc, x, y, HICON(info.hCursor.0), 0, 0, 0, None, DI_NORMAL);
                        let _ = surface.ReleaseDC(None);
                    }
                }
            }
        }
        Some(copy)
    }
}

/// Desktop Duplication of the game's monitor, cropped to the game window.
/// Works with exclusive fullscreen and shows no capture border.
pub struct ScreenCapture {
    hwnd: HWND,
    device: ID3D11Device,
    output: IDXGIOutput1,
    duplication: IDXGIOutputDuplication,
    origin: POINT,
    /// Set when the mouse pointer is recorded.
    pointer: Option<Pointer>,
}

impl ScreenCapture {
    pub fn new(gpu: &Gpu, hwnd: HWND, cursor: bool) -> Result<Self> {
        let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
        let adapter = match &gpu.adapter {
            Some(adapter) => adapter.clone(),
            None => unsafe { gpu.device.cast::<IDXGIDevice>()?.GetAdapter()? },
        };
        for index in 0..16 {
            let Ok(output) = (unsafe { adapter.EnumOutputs(index) }) else { break };
            let desc = unsafe { output.GetDesc()? };
            if desc.Monitor != monitor {
                continue;
            }
            let output: IDXGIOutput1 = output.cast()?;
            let duplication = unsafe { output.DuplicateOutput(&gpu.device)? };
            let origin = POINT { x: desc.DesktopCoordinates.left, y: desc.DesktopCoordinates.top };
            let pointer = if cursor { Pointer::new(&gpu.device) } else { None };
            return Ok(Self { hwnd, device: gpu.device.clone(), output, duplication, origin, pointer });
        }
        Err(fail())
    }

    /// The window's client area, in the monitor texture's coordinates.
    fn window_region(&self) -> RECT {
        let mut client = RECT::default();
        let mut corner = POINT::default();
        unsafe {
            let _ = GetClientRect(self.hwnd, &mut client);
            let _ = ClientToScreen(self.hwnd, &mut corner);
        }
        let left = corner.x - self.origin.x;
        let top = corner.y - self.origin.y;
        RECT { left, top, right: left + client.right, bottom: top + client.bottom }
    }

    pub fn size(&self) -> (u32, u32) {
        let region = self.window_region();
        ((region.right - region.left).max(2) as u32, (region.bottom - region.top).max(2) as u32)
    }

    pub fn latest(&mut self) -> Result<Option<Frame>> {
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;
        match unsafe { self.duplication.AcquireNextFrame(0, &mut info, &mut resource) } {
            Ok(()) => {}
            Err(error) if error.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(None),
            Err(error) if error.code() == DXGI_ERROR_ACCESS_LOST => {
                // Mode change or fullscreen switch: start duplicating again.
                self.duplication = unsafe { self.output.DuplicateOutput(&self.device)? };
                return Ok(None);
            }
            Err(error) => return Err(error),
        }
        // LastPresentTime 0: only the mouse moved, the picture is the same
        // (a new frame all the same when the pointer is recorded).
        let moved = self.pointer.is_some() && info.LastMouseUpdateTime != 0;
        let texture = resource.filter(|_| info.LastPresentTime != 0 || moved).and_then(|resource| resource.cast::<ID3D11Texture2D>().ok());
        let Some(texture) = texture else {
            unsafe {
                let _ = self.duplication.ReleaseFrame();
            }
            return Ok(None);
        };
        if let Some(pointer) = &mut self.pointer {
            if let Some(copy) = pointer.draw(&self.device, &texture, self.origin) {
                unsafe {
                    let _ = self.duplication.ReleaseFrame();
                }
                return Ok(Some(Frame { _hold: Hold::Copy, texture: copy, region: self.window_region() }));
            }
        }
        Ok(Some(Frame { _hold: Hold::Screen(self.duplication.clone()), texture, region: self.window_region() }))
    }
}

/// Either way of capturing the game.
pub enum Capture {
    Window(WindowCapture),
    Screen(ScreenCapture),
}

impl Capture {
    /// Window capture, or screen capture when asked or when window capture fails.
    /// `cursor`: the mouse pointer is part of the picture.
    pub fn open(gpu: &Gpu, hwnd: HWND, prefer_screen: bool, cursor: bool) -> Result<Self> {
        if !prefer_screen {
            match WindowCapture::new(gpu, hwnd, cursor) {
                Ok(capture) => return Ok(Self::Window(capture)),
                Err(_) => return ScreenCapture::new(gpu, hwnd, cursor).map(Self::Screen),
            }
        }
        match ScreenCapture::new(gpu, hwnd, cursor) {
            Ok(capture) => Ok(Self::Screen(capture)),
            Err(_) => WindowCapture::new(gpu, hwnd, cursor).map(Self::Window),
        }
    }

    /// Only the asked way, no fallback (the game window can refuse window
    /// capture for a moment while it starts: better to try again soon).
    pub fn open_strict(gpu: &Gpu, hwnd: HWND, screen: bool, cursor: bool) -> Result<Self> {
        if screen {
            ScreenCapture::new(gpu, hwnd, cursor).map(Self::Screen)
        } else {
            WindowCapture::new(gpu, hwnd, cursor).map(Self::Window)
        }
    }

    pub fn size(&self) -> (u32, u32) {
        match self {
            Self::Window(capture) => capture.size(),
            Self::Screen(capture) => capture.size(),
        }
    }

    pub fn latest(&mut self) -> Result<Option<Frame>> {
        match self {
            Self::Window(capture) => capture.latest(),
            Self::Screen(capture) => capture.latest(),
        }
    }

    pub fn is_screen(&self) -> bool {
        matches!(self, Self::Screen(_))
    }

    pub fn window(&self) -> HWND {
        match self {
            Self::Window(capture) => capture.hwnd,
            Self::Screen(capture) => capture.hwnd,
        }
    }

    /// The window still exists (it closes when the game ends).
    pub fn is_alive(&self) -> bool {
        unsafe { IsWindow(Some(self.window())).as_bool() }
    }

    pub fn is_minimized(&self) -> bool {
        unsafe { IsIconic(self.window()).as_bool() }
    }
}

/// The process id that owns a window (for game-only audio). Only the id is
/// read; the process itself is never opened.
pub fn window_process_id(window: HWND) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
    pid
}

/// The League game window, when a game is running.
pub fn find_game_window() -> Option<HWND> {
    find_window_by_class(GAME_WINDOW_CLASS)
}

/// The game window's client area on the screen (x, y, width, height), when a game window is open and not minimised.
pub fn game_area() -> Option<(i32, i32, i32, i32)> {
    let window = find_game_window()?;
    if unsafe { IsIconic(window).as_bool() } {
        return None;
    }
    let mut client = RECT::default();
    let mut corner = POINT::default();
    unsafe {
        GetClientRect(window, &mut client).ok()?;
        ClientToScreen(window, &mut corner).ok().ok()?;
    }
    (client.right >= 200 && client.bottom >= 200).then_some((corner.x, corner.y, client.right, client.bottom))
}

/// The League client's visible main window (where champ select happens).
pub fn find_client_window() -> Option<HWND> {
    struct Search {
        found: Option<(HWND, i64)>,
    }
    unsafe extern "system" fn visit(window: HWND, data: LPARAM) -> windows::core::BOOL {
        let search = unsafe { &mut *(data.0 as *mut Search) };
        if unsafe { !IsWindowVisible(window).as_bool() } {
            return true.into();
        }
        let mut class = [0u16; 64];
        let length = unsafe { GetClassNameW(window, &mut class) }.max(0) as usize;
        if String::from_utf16_lossy(&class[..length]) != CLIENT_WINDOW_CLASS {
            return true.into();
        }
        let mut title = [0u16; 128];
        let length = unsafe { GetWindowTextW(window, &mut title) }.max(0) as usize;
        if String::from_utf16_lossy(&title[..length]) != CLIENT_WINDOW_TITLE {
            return true.into();
        }
        let mut client = RECT::default();
        unsafe {
            let _ = GetClientRect(window, &mut client);
        }
        let area = i64::from(client.right) * i64::from(client.bottom);
        if area > search.found.map_or(0, |(_, best)| best) {
            search.found = Some((window, area));
        }
        true.into()
    }
    let mut search = Search { found: None };
    unsafe {
        let _ = EnumWindows(Some(visit), LPARAM(&mut search as *mut Search as isize));
    }
    search.found.map(|(window, _)| window)
}

/// Size of the monitor a window is on (the game usually fills it).
pub fn monitor_size(window: HWND) -> Option<(u32, u32)> {
    let monitor = unsafe { MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST) };
    let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        return None;
    }
    let rect = info.rcMonitor;
    let size = ((rect.right - rect.left).max(0) as u32, (rect.bottom - rect.top).max(0) as u32);
    (size.0 >= 2 && size.1 >= 2).then_some(size)
}

pub fn find_window_by_class(class: &str) -> Option<HWND> {
    let window = unsafe { FindWindowW(&HSTRING::from(class), PCWSTR::null()) }.ok()?;
    (!window.is_invalid()).then_some(window)
}

/// The first visible top-level window whose title contains `needle` (tests).
pub fn find_window_by_title(needle: &str) -> Option<HWND> {
    struct Search {
        needle: String,
        found: Option<HWND>,
    }
    unsafe extern "system" fn visit(window: HWND, data: LPARAM) -> windows::core::BOOL {
        let search = unsafe { &mut *(data.0 as *mut Search) };
        if unsafe { !IsWindowVisible(window).as_bool() } {
            return true.into();
        }
        let mut title = [0u16; 512];
        let length = unsafe { GetWindowTextW(window, &mut title) }.max(0) as usize;
        let title = String::from_utf16_lossy(&title[..length]).to_lowercase();
        if !title.is_empty() && title.contains(&search.needle) {
            search.found = Some(window);
            return false.into();
        }
        true.into()
    }
    let mut search = Search { needle: needle.to_lowercase(), found: None };
    unsafe {
        let _ = EnumWindows(Some(visit), LPARAM(&mut search as *mut Search as isize));
    }
    search.found
}
