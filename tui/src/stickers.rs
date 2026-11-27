//! 貼圖資料：擁有的貼圖組、最近用過的貼圖、動態貼圖（APNG）的解碼。

use crate::{model, store};
use serde_json::Value;
use std::collections::HashMap;

/// 一組擁有的貼圖。
pub(crate) struct StickerPack {
    pub(crate) name: String,
    pub(crate) stickers: Vec<model::Sticker>,
    /// 每張貼圖的圖檔：貼圖 id → （網址, 是不是動態的）。
    pub(crate) art: HashMap<String, (String, bool)>,
}

/// `stickers` 的回覆：{ packages: [{ id, name, version, stickers: [{ id, url, animated }] }] }。
pub(crate) fn parse_packs(v: &Value) -> Vec<StickerPack> {
    v.get("packages")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|p| {
                    let pkg = p.get("id")?.as_str()?.to_string();
                    let ver = p.get("version").and_then(Value::as_u64).unwrap_or(0).to_string();
                    let mut art = HashMap::new();
                    let stickers = p
                        .get("stickers")?
                        .as_array()?
                        .iter()
                        .filter_map(|st| {
                            let id = st.get("id")?.as_str()?.to_string();
                            let url = st.get("url").and_then(Value::as_str).unwrap_or("").to_string();
                            art.insert(id.clone(), (url, st.get("animated").and_then(Value::as_bool) == Some(true)));
                            Some(model::Sticker { id, pkg: pkg.clone(), ver: ver.clone() })
                        })
                        .collect::<Vec<_>>();
                    let name = p.get("name").and_then(Value::as_str).unwrap_or(&pkg).to_string();
                    (!stickers.is_empty()).then_some(StickerPack { name, stickers, art })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 解開 APNG 的每一格（已經照 APNG 的規則疊好），回傳（圖, 毫秒）。不是 APNG 或解不開就是 None。
/// ponytail: 最多取 120 格，太長的動畫後面就不播了；貼圖通常幾十格。
pub(crate) fn decode_apng(path: &str) -> Option<Vec<(image::DynamicImage, u32)>> {
    use image::AnimationDecoder;
    let file = std::io::BufReader::new(std::fs::File::open(path).ok()?);
    let decoder = image::codecs::png::PngDecoder::new(file).ok()?;
    if !decoder.is_apng().ok()? {
        return None;
    }
    let frames: Vec<(image::DynamicImage, u32)> = decoder
        .apng()
        .ok()?
        .into_frames()
        .take(120)
        .filter_map(Result::ok)
        .map(|f| {
            let (n, d) = f.delay().numer_denom_ms();
            let ms = n.checked_div(d).map_or(100, |ms| ms.clamp(20, 2000));
            (image::DynamicImage::ImageRgba8(f.into_buffer()), ms)
        })
        .collect();
    (frames.len() > 1).then_some(frames)
}

/// 貼圖選單每一格的大小（欄, 列）。
pub(crate) const STICKER_CELL: (u16, u16) = (12, 6);

/// 貼圖選單最多記幾張。
pub(crate) const STICKERS_MAX: usize = 48;

pub(crate) fn stickers_path() -> std::path::PathBuf {
    store::dir().join("stickers")
}

/// stickers 檔：一行一張「id<Tab>貼圖組<Tab>版本」，最近的在前。
pub(crate) fn load_stickers() -> Vec<model::Sticker> {
    std::fs::read_to_string(stickers_path())
        .unwrap_or_default()
        .lines()
        .filter_map(|l| {
            let mut f = l.split('\t');
            let st = model::Sticker { id: f.next()?.into(), pkg: f.next()?.into(), ver: f.next()?.into() };
            [&st.id, &st.pkg, &st.ver].iter().all(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit())).then_some(st)
        })
        .collect()
}
