use serde_json::{json, to_writer};
use std::io::{self, BufRead, Write};
use teamharness_parse_command::parse_command;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut output = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let input: Vec<u16> = serde_json::from_str(&line?)?;
        let result = match parse_command(&input) {
            Ok(value) => json!({"ok": true, "value": value}),
            Err(error) => json!({"ok": false, "error": error}),
        };
        to_writer(&mut output, &result)?;
        writeln!(output)?;
        output.flush()?;
    }
    Ok(())
}
