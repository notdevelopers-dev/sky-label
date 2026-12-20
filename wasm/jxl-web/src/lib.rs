//! Декодер JPEG XL для лінійних DNG у статичній версії (Samsung Expert RAW та подібні:
//! кадр розбито на плитки, кожна — окремий потік JPEG XL). Простий C-ABI без wasm-bindgen:
//! JS кладе байти плитки в пам'ять модуля (`jxl_alloc`), викликає `jxl_decode` і читає
//! цілі відліки u16 (`jxl_out`), чергуючи канали, — як їх віддає imagecodecs.jpegxl_decode.

use std::cell::RefCell;

#[derive(Default)]
struct State {
    width: u32,
    height: u32,
    channels: u32,
    bits: u32,
    out: Vec<u16>,
    err: String,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

/// Буфер на `len` байтів для вхідних даних; звільняє його `jxl_decode` (або `jxl_free`).
#[no_mangle]
pub extern "C" fn jxl_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len);
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// # Safety
/// `ptr` і `len` — від `jxl_alloc`, буфер ще не звільнено.
#[no_mangle]
pub unsafe extern "C" fn jxl_free(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len));
}

fn decode(data: Vec<u8>) -> Result<State, String> {
    let image = jxl_oxide::JxlImage::builder()
        .read(data.as_slice())
        .map_err(|e| format!("не вдалося прочитати JPEG XL: {e}"))?;
    drop(data); // декодер тримає власну копію потоку: вхідна вже не потрібна (на 12 Мп — ~20 МБ)
    let bit_depth = image.image_header().metadata.bit_depth;
    let bits = match bit_depth {
        jxl_oxide::image::BitDepth::IntegerSample { bits_per_sample } if (1..=16).contains(&bits_per_sample) => bits_per_sample,
        _ => return Err(format!("непідтримувана глибина відліків JPEG XL: {bit_depth:?}")),
    };
    if image.num_loaded_keyframes() == 0 {
        return Err("у потоці JPEG XL немає кадру".into());
    }
    let render = image
        .render_frame(0)
        .map_err(|e| format!("не вдалося декодувати JPEG XL: {e}"))?;
    // Потоком, шматками: повна копія кадру у f32 (12 байтів на піксель) не потрібна — на 12 Мп це 144 МБ
    let mut stream = render.stream();
    let (width, height, channels) = (stream.width(), stream.height(), stream.channels());
    let max = ((1u32 << bits) - 1) as f32;
    let mut out = Vec::with_capacity(width as usize * height as usize * channels as usize);
    let mut chunk = vec![0f32; 1 << 16];
    loop {
        let n = stream.write_to_buffer(&mut chunk);
        if n == 0 {
            break;
        }
        out.extend(chunk[..n].iter().map(|&v| (v * max).round().clamp(0.0, max) as u16));
    }
    Ok(State {
        width,
        height,
        channels,
        bits,
        out,
        err: String::new(),
    })
}

/// Декодує плитку; 0 — успіх, 1 — помилка (текст — `jxl_err_ptr`/`jxl_err_len`).
///
/// # Safety
/// `ptr` і `len` — від `jxl_alloc`; буфер звільняється тут.
#[no_mangle]
pub unsafe extern "C" fn jxl_decode(ptr: *mut u8, len: usize) -> u32 {
    let result = decode(Vec::from_raw_parts(ptr, len, len));
    STATE.with(|s| {
        let mut s = s.borrow_mut();
        match result {
            Ok(state) => {
                *s = state;
                0
            }
            Err(err) => {
                *s = State { err, ..State::default() };
                1
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn jxl_width() -> u32 {
    STATE.with(|s| s.borrow().width)
}

#[no_mangle]
pub extern "C" fn jxl_height() -> u32 {
    STATE.with(|s| s.borrow().height)
}

#[no_mangle]
pub extern "C" fn jxl_channels() -> u32 {
    STATE.with(|s| s.borrow().channels)
}

#[no_mangle]
pub extern "C" fn jxl_bits() -> u32 {
    STATE.with(|s| s.borrow().bits)
}

/// Відліки останньої плитки: width × height × channels значень u16, канали чергуються.
#[no_mangle]
pub extern "C" fn jxl_out() -> *const u16 {
    STATE.with(|s| s.borrow().out.as_ptr())
}

#[no_mangle]
pub extern "C" fn jxl_err_ptr() -> *const u8 {
    STATE.with(|s| s.borrow().err.as_ptr())
}

#[no_mangle]
pub extern "C" fn jxl_err_len() -> usize {
    STATE.with(|s| s.borrow().err.len())
}

/// Звільнити відліки, щоб між файлами модуль не тримав пам'ять.
#[no_mangle]
pub extern "C" fn jxl_release() {
    STATE.with(|s| *s.borrow_mut() = State::default());
}
