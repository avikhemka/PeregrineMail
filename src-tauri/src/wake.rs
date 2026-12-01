//! System wake and network-change hooks → `Supervisor::wake_all` (sends `wake-workers`, so an
//! engine sleeping out its 120 s connection-error backoff retries at once; engine-protocol
//! §1.5/§1.6). Owner: W1.
//!
//! No extra crates: raw FFI to IOKit (`IORegisterForSystemPower`, `kIOMessageSystemHasPoweredOn`)
//! and SystemConfiguration (`SCNetworkReachability` for 0.0.0.0, which fires on any change of
//! the default route), both scheduled on one dedicated CFRunLoop thread. Events are debounced
//! (trailing, `DEBOUNCE`): wake and Wi-Fi rejoin come in bursts, and the network is often not
//! up yet at the instant of wake.

use std::sync::mpsc;
use std::time::Duration;

pub const DEBOUNCE: Duration = Duration::from_secs(3);

/// Calls `fire` once per burst of events: after `quiet` passes with no new event. Returns when
/// every sender is dropped.
pub fn debounce_loop(rx: mpsc::Receiver<&'static str>, quiet: Duration, fire: impl Fn(&str)) {
    while let Ok(mut why) = rx.recv() {
        loop {
            match rx.recv_timeout(quiet) {
                Ok(w) => why = w,
                Err(mpsc::RecvTimeoutError::Timeout) => break,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    fire(why);
                    return;
                }
            }
        }
        fire(why);
    }
}

/// Starts the monitor threads; `on_wake` runs (debounced) on its own thread.
pub fn start(on_wake: impl Fn() + Send + 'static) {
    let (tx, rx) = mpsc::channel::<&'static str>();
    let spawned = std::thread::Builder::new()
        .name("peregrine-wake-debounce".into())
        .spawn(move || {
            debounce_loop(rx, DEBOUNCE, |why| {
                log::info!("wake: {why}; sending wake-workers");
                on_wake();
            })
        });
    if let Err(e) = spawned {
        log::error!("wake: could not start the debounce thread: {e}");
        return;
    }
    #[cfg(target_os = "macos")]
    macos::start(tx);
    #[cfg(not(target_os = "macos"))]
    drop(tx);
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::c_void;
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::mpsc::Sender;

    type CFRunLoopRef = *mut c_void;
    type CFRunLoopSourceRef = *mut c_void;
    type CFStringRef = *const c_void;
    type IONotificationPortRef = *mut c_void;
    type IoObject = u32;
    type IoConnect = u32;
    type SCNetworkReachabilityRef = *mut c_void;

    #[repr(C)]
    struct SCNetworkReachabilityContext {
        version: isize,
        info: *mut c_void,
        retain: *const c_void,
        release: *const c_void,
        copy_description: *const c_void,
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFRunLoopDefaultMode: CFStringRef;
        fn CFRunLoopGetCurrent() -> CFRunLoopRef;
        fn CFRunLoopAddSource(rl: CFRunLoopRef, source: CFRunLoopSourceRef, mode: CFStringRef);
        fn CFRunLoopRun();
    }

    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        fn IORegisterForSystemPower(
            refcon: *mut c_void,
            port: *mut IONotificationPortRef,
            callback: extern "C" fn(*mut c_void, IoObject, u32, *mut c_void),
            notifier: *mut IoObject,
        ) -> IoConnect;
        fn IONotificationPortGetRunLoopSource(port: IONotificationPortRef) -> CFRunLoopSourceRef;
        fn IOAllowPowerChange(kernel_port: IoConnect, notification_id: isize) -> i32;
    }

    #[link(name = "SystemConfiguration", kind = "framework")]
    unsafe extern "C" {
        fn SCNetworkReachabilityCreateWithAddress(
            allocator: *const c_void,
            address: *const libc::sockaddr,
        ) -> SCNetworkReachabilityRef;
        fn SCNetworkReachabilitySetCallback(
            target: SCNetworkReachabilityRef,
            callout: extern "C" fn(SCNetworkReachabilityRef, u32, *mut c_void),
            context: *mut SCNetworkReachabilityContext,
        ) -> u8;
        fn SCNetworkReachabilityScheduleWithRunLoop(
            target: SCNetworkReachabilityRef,
            run_loop: CFRunLoopRef,
            mode: CFStringRef,
        ) -> u8;
    }

    // IOKit/IOMessage.h: iokit_common_msg(x) = 0xE0000000 | x.
    const MSG_CAN_SYSTEM_SLEEP: u32 = 0xE000_0270;
    const MSG_SYSTEM_WILL_SLEEP: u32 = 0xE000_0280;
    const MSG_SYSTEM_HAS_POWERED_ON: u32 = 0xE000_0300;
    /// kSCNetworkReachabilityFlagsReachable.
    const REACHABLE: u32 = 1 << 1;

    static ROOT_PORT: AtomicU32 = AtomicU32::new(0);
    static TX: OnceLock<std::sync::Mutex<Sender<&'static str>>> = OnceLock::new();

    fn notify(why: &'static str) {
        if let Some(tx) = TX.get() {
            if let Ok(tx) = tx.lock() {
                let _ = tx.send(why);
            }
        }
    }

    extern "C" fn power_cb(_refcon: *mut c_void, _service: IoObject, msg: u32, arg: *mut c_void) {
        match msg {
            // Must be acknowledged or sleep is delayed by 30 s.
            MSG_CAN_SYSTEM_SLEEP | MSG_SYSTEM_WILL_SLEEP => unsafe {
                IOAllowPowerChange(ROOT_PORT.load(Ordering::SeqCst), arg as isize);
            },
            MSG_SYSTEM_HAS_POWERED_ON => notify("system wake"),
            _ => {}
        }
    }

    extern "C" fn reach_cb(_target: SCNetworkReachabilityRef, flags: u32, _info: *mut c_void) {
        if flags & REACHABLE != 0 {
            notify("network change");
        }
    }

    pub fn start(tx: Sender<&'static str>) {
        if TX.set(std::sync::Mutex::new(tx)).is_err() {
            log::warn!("wake: monitor already started");
            return;
        }
        let spawned = std::thread::Builder::new()
            .name("peregrine-wake-monitor".into())
            .spawn(|| unsafe {
                let rl = CFRunLoopGetCurrent();
                let mut port: IONotificationPortRef = std::ptr::null_mut();
                let mut notifier: IoObject = 0;
                let root = IORegisterForSystemPower(
                    std::ptr::null_mut(),
                    &mut port,
                    power_cb,
                    &mut notifier,
                );
                if root == 0 || port.is_null() {
                    log::warn!("wake: IORegisterForSystemPower failed; no wake hook");
                } else {
                    ROOT_PORT.store(root, Ordering::SeqCst);
                    CFRunLoopAddSource(
                        rl,
                        IONotificationPortGetRunLoopSource(port),
                        kCFRunLoopDefaultMode,
                    );
                }

                let mut addr: libc::sockaddr_in = std::mem::zeroed();
                addr.sin_len = std::mem::size_of::<libc::sockaddr_in>() as u8;
                addr.sin_family = libc::AF_INET as u8;
                let target = SCNetworkReachabilityCreateWithAddress(
                    std::ptr::null(),
                    &addr as *const libc::sockaddr_in as *const libc::sockaddr,
                );
                let mut ctx = SCNetworkReachabilityContext {
                    version: 0,
                    info: std::ptr::null_mut(),
                    retain: std::ptr::null(),
                    release: std::ptr::null(),
                    copy_description: std::ptr::null(),
                };
                if target.is_null()
                    || SCNetworkReachabilitySetCallback(target, reach_cb, &mut ctx) == 0
                    || SCNetworkReachabilityScheduleWithRunLoop(target, rl, kCFRunLoopDefaultMode)
                        == 0
                {
                    log::warn!("wake: SCNetworkReachability setup failed; no network hook");
                }
                // Objects stay alive for the life of the app (never released).
                CFRunLoopRun();
            });
        if let Err(e) = spawned {
            log::error!("wake: could not start the monitor thread: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn bursts_fire_once_after_quiet() {
        let (tx, rx) = mpsc::channel();
        let fired = Arc::new(Mutex::new(Vec::<String>::new()));
        let f2 = fired.clone();
        let t = std::thread::spawn(move || {
            debounce_loop(rx, Duration::from_millis(100), |w| f2.lock().unwrap().push(w.into()))
        });
        for _ in 0..5 {
            tx.send("network change").unwrap();
            std::thread::sleep(Duration::from_millis(20));
        }
        tx.send("system wake").unwrap();
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(*fired.lock().unwrap(), ["system wake"], "one fire per burst, last reason");
        tx.send("network change").unwrap();
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(fired.lock().unwrap().len(), 2, "a later burst fires again");
        drop(tx);
        t.join().unwrap();
    }

    #[test]
    fn pending_burst_fires_on_disconnect() {
        let (tx, rx) = mpsc::channel();
        let n = Arc::new(Mutex::new(0));
        let n2 = n.clone();
        tx.send("system wake").unwrap();
        drop(tx);
        debounce_loop(rx, Duration::from_secs(10), |_| *n2.lock().unwrap() += 1);
        assert_eq!(*n.lock().unwrap(), 1);
    }

    /// Registers the real IOKit/SystemConfiguration hooks (no events expected in a test).
    #[test]
    #[ignore = "registers system power/network notifications"]
    fn monitor_starts() {
        let _ = env_logger::builder().is_test(true).try_init();
        start(|| {});
        std::thread::sleep(Duration::from_millis(500));
    }
}
