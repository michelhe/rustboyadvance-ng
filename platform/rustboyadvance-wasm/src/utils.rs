use std::panic;
use std::sync::Once;
use wasm_bindgen::JsValue;

static PANIC_HOOK_INIT: Once = Once::new();

fn notify_js_panic(message: &str) {
    let global = js_sys::global();
    if let Ok(handler) = js_sys::Reflect::get(&global, &JsValue::from_str("__rbaOnWasmPanic"))
        && let Ok(func) = wasm_bindgen::JsCast::dyn_into::<js_sys::Function>(handler)
    {
        let _ = func.call1(&JsValue::NULL, &JsValue::from_str(message));
    }
}

pub fn set_panic_hook() {
    PANIC_HOOK_INIT.call_once(|| {
        panic::set_hook(Box::new(|info| {
            #[cfg(feature = "console_error_panic_hook")]
            console_error_panic_hook::hook(info);

            let location = info
                .location()
                .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
                .unwrap_or_else(|| "<unknown>".to_string());
            let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.clone()
            } else {
                "WASM panic".to_string()
            };
            let msg = format!("WASM panic at {}: {}", location, payload);
            notify_js_panic(&msg);
        }));
    });
}
