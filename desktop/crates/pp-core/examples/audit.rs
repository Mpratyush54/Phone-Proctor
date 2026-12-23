//! Read-only run of the integrity audit on this machine (no lockdown, no network lock, nothing
//! is changed). Prints a sanitized summary: counts, the signers seen, the hint fields.
//!
//!   cargo run -p pp-core --example audit [-- --full]

use std::collections::BTreeMap;
use std::time::Instant;

fn main() {
    let full = std::env::args().any(|a| a == "--full");
    let started = Instant::now();
    let facts = pp_core::audit::collect();
    let first = started.elapsed();
    let again = Instant::now();
    let _ = pp_core::audit::collect();
    let cached = again.elapsed();
    match &facts.processes {
        Ok(list) => {
            let mut status: BTreeMap<String, usize> = BTreeMap::new();
            let mut signers: BTreeMap<String, usize> = BTreeMap::new();
            let mut catalog = 0;
            for p in list {
                *status.entry(format!("{:?}", p.signature.status)).or_default() += 1;
                if p.signature.catalog {
                    catalog += 1;
                }
                if let Some(s) = &p.signature.signer {
                    *signers.entry(s.clone()).or_default() += 1;
                }
            }
            println!("processes: {} (status {:?}; {catalog} verified by a Windows catalog)", list.len(), status);
            println!("signers ({}): {:?}", signers.len(), signers);
        }
        Err(e) => println!("processes: error {e}"),
    }
    println!("first audit {first:?}, cached audit {cached:?}");
    let (fields, errors) = pp_core::audit::hint_fields(&facts);
    for (k, v) in &fields {
        let text = v.to_string();
        if full || text.len() < 400 {
            println!("{k}: {text}");
        } else {
            println!("{k}: {} entries", v.as_array().map_or(0, |a| a.len()));
        }
    }
    println!("errors: {errors:?}");
    match pp_core::integrity::blocked_apps() {
        Ok(apps) => println!("blocked_apps(): {} rows, e.g. {:?}", apps.len(), apps.iter().take(5).collect::<Vec<_>>()),
        Err(e) => println!("blocked_apps(): error {e}"),
    }
}
