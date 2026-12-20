// Версія залежності tetra3 з Cargo.lock → TETRA3_VERSION для t3_version(): сторінка звіряє її
// з версією tetra3rs, якою зібрано tetra3.db (manifest.json), до завантаження бази.
fn main() {
    println!("cargo:rerun-if-changed=Cargo.lock");
    let lock = std::fs::read_to_string("Cargo.lock").expect("Cargo.lock");
    let mut lines = lock.lines();
    while let Some(l) = lines.next() {
        if l.trim() == "name = \"tetra3\"" {
            let v = lines.next().unwrap().trim();
            let v = v.strip_prefix("version = \"").and_then(|v| v.strip_suffix('"')).expect("версія tetra3");
            println!("cargo:rustc-env=TETRA3_VERSION={v}");
            return;
        }
    }
    panic!("tetra3 немає в Cargo.lock");
}
