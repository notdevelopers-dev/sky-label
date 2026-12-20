//! tetra3 для браузера: база шаблонів з пам'яті, розв'язок за списком центрів зір,
//! перетворення піксель → небо для знайденого розв'язку.
//!
//! Інтерфейс — прості функції з числами й вказівниками в пам'ять модуля, тож
//! у JavaScript потрібна лише мінімальна заглушка WASI (див. frontend/src/engine/tetra3.ts).
//! Пікселі — від центру кадру, x вправо, y вниз (як у tetra3rs для Python).

use std::cell::RefCell;
use tetra3::{Centroid, SolveConfig, SolverDatabase};

thread_local! {
    static DB: RefCell<Option<SolverDatabase>> = const { RefCell::new(None) };
    static SOL: RefCell<Option<tetra3::Solution>> = const { RefCell::new(None) };
}

/// Версія tetra3, з якою зібрано модуль: major·10000 + minor·100 + patch (0.14.0 → 1400).
#[no_mangle]
pub extern "C" fn t3_version() -> i32 {
    let mut p = env!("TETRA3_VERSION").split('.').map(|x| x.parse::<i32>().unwrap_or(0));
    let (a, b, c) = (p.next().unwrap_or(0), p.next().unwrap_or(0), p.next().unwrap_or(0));
    a * 10000 + b * 100 + c
}

/// Виділити `len` байтів у пам'яті модуля (туди JS копіює базу; t3_load_db забирає їх як Vec<u8>).
#[no_mangle]
pub extern "C" fn t3_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len);
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

#[no_mangle]
pub unsafe extern "C" fn t3_free(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len));
}

/// Буфер, вирівняний на 8 байтів, для масивів f32/f64 (t3_alloc дає Vec<u8>, вирівняний лише на 1).
/// Порожній запит дає 8 байтів: вказівник завжди справжній і вирівняний.
fn aligned(len: usize) -> std::alloc::Layout {
    std::alloc::Layout::from_size_align(len.max(8), 8).expect("розмір буфера")
}

#[no_mangle]
pub extern "C" fn t3_alloc_aligned(len: usize) -> *mut u8 {
    unsafe { std::alloc::alloc(aligned(len)) }
}

#[no_mangle]
pub unsafe extern "C" fn t3_free_aligned(ptr: *mut u8, len: usize) {
    std::alloc::dealloc(ptr, aligned(len));
}

/// Завантажити базу з буфера, виділеного t3_alloc (модуль забирає його собі).
/// Повертає кількість зір у базі або -1.
#[no_mangle]
pub unsafe extern "C" fn t3_load_db(ptr: *mut u8, len: usize) -> i32 {
    let bytes = Vec::from_raw_parts(ptr, len, len);
    match SolverDatabase::from_vec(bytes) {
        Ok(db) => {
            let n = db.star_catalog.len() as i32;
            DB.with(|d| *d.borrow_mut() = Some(db));
            n
        }
        Err(_) => -1,
    }
}

/// Розв'язати кадр. `cents` — n трійок f32 (x, y, яскравість), x і y від центру кадру.
/// Повертає 1, якщо розв'язок знайдено, 0 — якщо ні, -1 — якщо базу не завантажено.
#[no_mangle]
pub unsafe extern "C" fn t3_solve(cents: *const f32, n: usize, width: u32, height: u32,
                                  fov_deg: f32, timeout_ms: u32) -> i32 {
    let data = std::slice::from_raw_parts(cents, n * 3);
    let centroids: Vec<Centroid> = data
        .chunks_exact(3)
        .map(|c| Centroid { x: c[0], y: c[1], mass: Some(c[2]), cov: None })
        .collect();
    let mut cfg = SolveConfig::new(fov_deg.to_radians(), width, height);
    cfg.solve_timeout_ms = Some(timeout_ms as u64);
    DB.with(|d| {
        let d = d.borrow();
        let Some(db) = d.as_ref() else { return -1 };
        let r = db.solve_from_centroids(&centroids, &cfg).ok();
        let ok = r.is_some() as i32;
        SOL.with(|s| *s.borrow_mut() = r);
        ok
    })
}

/// Відомості про останній розв'язок: [зір збіглося, rms (″), імовірність хибного збігу, мс].
#[no_mangle]
pub unsafe extern "C" fn t3_info(out: *mut f64) -> i32 {
    SOL.with(|s| match s.borrow().as_ref() {
        Some(r) => {
            let o = std::slice::from_raw_parts_mut(out, 4);
            o[0] = r.num_matches as f64;
            o[1] = (r.rmse_rad as f64).to_degrees() * 3600.0;
            o[2] = r.prob;
            o[3] = r.solve_time_ms as f64;
            1
        }
        None => 0,
    })
}

/// Піксель (від центру кадру) → RA, Dec у градусах за останнім розв'язком.
#[no_mangle]
pub unsafe extern "C" fn t3_pixel_to_world(x: f64, y: f64, out: *mut f64) -> i32 {
    SOL.with(|s| match s.borrow().as_ref() {
        Some(r) => {
            let (ra, dec) = r.pixel_to_world(x, y);
            let o = std::slice::from_raw_parts_mut(out, 2);
            o[0] = ra;
            o[1] = dec;
            1
        }
        None => 0,
    })
}
