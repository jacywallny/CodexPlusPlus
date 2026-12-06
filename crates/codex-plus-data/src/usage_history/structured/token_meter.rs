use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};

#[derive(Deserialize)]
struct Meter<'a> {
    #[serde(borrow)]
    info: Option<&'a RawValue>,
}

#[derive(Default, Deserialize)]
struct Counts<'a> {
    #[serde(borrow)]
    total_token_usage: Option<&'a RawValue>,
    #[serde(borrow)]
    last_token_usage: Option<&'a RawValue>,
}

fn counts(raw: &str) -> serde_json::Result<Counts<'_>> {
    let meter = serde_json::from_str::<Meter<'_>>(raw)?;
    match meter.info {
        Some(info) if info.get().starts_with('{') => serde_json::from_str(info.get()),
        _ => Ok(Counts::default()),
    }
}

pub(super) fn selected_bytes(raw: &str) -> usize {
    counts(raw).map_or(0, |counts| {
        [counts.total_token_usage, counts.last_token_usage]
            .into_iter()
            .flatten()
            .map(|value| value.get().len())
            .sum()
    })
}

pub(super) fn payload(raw: &str) -> serde_json::Result<Value> {
    let counts = counts(raw)?;
    let decode = |value: Option<&RawValue>| -> serde_json::Result<Value> {
        serde_json::from_str(value.unwrap_or(RawValue::NULL).get())
    };
    Ok(json!({
        "type": "token_count",
        "info": {
            "total_token_usage": decode(counts.total_token_usage)?,
            "last_token_usage": decode(counts.last_token_usage)?,
        },
    }))
}
