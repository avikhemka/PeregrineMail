//! Answer chips' offline eval (docs/answer-chips.md §16): `cargo run --bin chips_eval -- --set
//! synthetic` replays the recorded cases in `tests/fixtures/chips/eval/` through the local
//! machinery and prints a Markdown report. Never sends anything.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(peregrine_lib::chips_eval(&args));
}
