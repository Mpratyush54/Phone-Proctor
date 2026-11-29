// No console window in release builds: a GUI app only.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    phone_proctor_exam::run();
}
