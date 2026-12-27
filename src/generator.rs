//! Uniform random passwords and deterministic, opt-in URL templates.
//!
//! Pattern passwords are readable and predictable. Use them only when a site
//! requires a convention; prefer the CSPRNG-backed Random mode everywhere else.

use rand_core::RngCore;
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop};

/// A generated password is wiped when dropped; intentionally not `Debug`.
#[derive(Zeroize, ZeroizeOnDrop)]
pub struct GeneratedSecret(String);

impl GeneratedSecret {
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl From<String> for GeneratedSecret {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for GeneratedSecret {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl Serialize for GeneratedSecret {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.expose())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RandomOptions {
    pub length: usize,
    pub upper: bool,
    pub lower: bool,
    pub digits: bool,
    pub symbols: bool,
}

impl Default for RandomOptions {
    fn default() -> Self {
        Self {
            length: 20,
            upper: true,
            lower: true,
            digits: true,
            symbols: true,
        }
    }
}

impl RandomOptions {
    /// Validate without copying password material into Tauri's request log.
    pub fn validate(&self) -> Result<(), String> {
        if !(8..=128).contains(&self.length) {
            return Err("长度需在 8–128 位之间".into());
        }
        if self.groups().is_empty() {
            return Err("请至少勾选一种字符类型".into());
        }
        if self.length < self.groups().len() {
            return Err("密码长度不足以包含每个已选字符类别".into());
        }
        if (self.length as u64)
            > u64::MAX / ((Self::SYMBOLS.len() as u64) * (Self::SYMBOLS.len() as u64 + 1))
        {
            return Err("密码过长，无法保持均匀随机".into());
        }
        Ok(())
    }

    fn groups(&self) -> Vec<&'static [u8]> {
        let mut groups = Vec::with_capacity(4);
        if self.upper {
            groups.push(Self::UPPER);
        }
        if self.lower {
            groups.push(Self::LOWER);
        }
        if self.digits {
            groups.push(Self::DIGITS);
        }
        if self.symbols {
            groups.push(Self::SYMBOLS);
        }
        groups
    }

    const UPPER: &'static [u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const LOWER: &'static [u8] = b"abcdefghijklmnopqrstuvwxyz";
    const DIGITS: &'static [u8] = b"0123456789";
    const SYMBOLS: &'static [u8] = b"!@#$%^&*()-_=+[],.?/";
}

pub fn fill_os_random(bytes: &mut [u8]) -> Result<(), String> {
    rand_core::OsRng
        .try_fill_bytes(bytes)
        .map_err(|_| "系统安全随机源暂不可用，请重试".into())
}

/// Unbiased sampling from an arbitrary range using a 128-bit comparison. A
/// simple `u64 % bound` would bias toward low values because 2^64 is not an
/// exact multiple of most alphabet sizes.
fn random_below(rng: &mut impl RngCore, upper: usize) -> Result<usize, String> {
    if upper == 0 || upper == 1 {
        return Ok(0);
    }
    let bound = upper as u128;
    let zone = (1_u128 << 64) - (1_u128 << 64) % bound;
    let mut buf = [0; 8];
    loop {
        rng.try_fill_bytes(&mut buf)
            .map_err(|_| "系统安全随机源暂不可用，请重试".to_string())?;
        let value = u64::from_le_bytes(buf) as u128;
        if value < zone {
            return Ok((value % bound) as usize);
        }
    }
}

pub fn generate_random(options: &RandomOptions) -> Result<GeneratedSecret, String> {
    generate_random_with(options, rand_core::OsRng)
}

pub(crate) fn generate_random_with(
    options: &RandomOptions,
    mut rng: impl RngCore,
) -> Result<GeneratedSecret, String> {
    options.validate()?;
    let groups = options.groups();
    let mut alphabet: Vec<u8> = groups.iter().flat_map(|s| s.iter().copied()).collect();
    alphabet.sort_unstable();
    alphabet.dedup();
    let full = (1_u8 << groups.len()) - 1;
    let class_of: Vec<u8> = alphabet
        .iter()
        .map(|c| {
            groups
                .iter()
                .enumerate()
                .find(|(_, group)| group.contains(c))
                .map_or(0, |(i, _)| 1_u8 << i)
        })
        .collect();
    // Rejection sampling makes every password satisfying the class rules
    // equally likely. In particular, class representatives are not inserted
    // into predictable positions and the remaining characters are not
    // mechanically shuffled to one side.
    for _ in 0..100_000 {
        let mut password = Vec::with_capacity(options.length);
        let mut seen = 0_u8;
        for _ in 0..options.length {
            let index = random_below(&mut rng, alphabet.len())?;
            password.push(alphabet[index]);
            seen |= class_of[index];
        }
        if seen == full {
            return String::from_utf8(password)
                .map(GeneratedSecret::from)
                .map_err(|_| "无法编码生成的密码".to_string());
        }
    }
    Err("无法生成满足所选字符类型和长度的密码，请调整设置".into())
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum UrlSource {
    /// e.g. `example` for `https://login.example.com/account?a=1`
    #[default]
    Domain,
    /// e.g. `login.example.com`
    Host,
    /// e.g. `login`
    Subdomain,
    /// e.g. `example.com`
    Base,
    /// e.g. `com`
    Extension,
    /// e.g. `account` for `/account/reset`
    Path,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct PatternPolicy {
    /// Require at least one ASCII uppercase letter.
    pub require_upper: bool,
    /// Require at least one ASCII lowercase letter.
    pub require_lower: bool,
    /// Drop every non-ASCII-alphanumeric character from the rendered rule.
    pub forbid_symbols: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PatternOptions {
    pub prefix: String,
    pub url: String,
    pub length: usize,
    pub source: UrlSource,
    pub avoid_ambiguous: bool,
    /// Optional characters after the URL component (e.g. punctuation/year).
    #[serde(default)]
    pub extra: String,
    /// Optional site password policy. Defaults preserve the 0.1–0.3 pattern.
    #[serde(default)]
    pub policy: PatternPolicy,
}

impl PatternOptions {
    pub fn validate(&self) -> Result<(), String> {
        if self.url.chars().count() > 2048 {
            return Err("网址不能超过 2048 个字符".into());
        }
        if self.prefix.is_empty() && self.extra.is_empty() {
            return Err("请至少填写固定前缀或结尾规则".into());
        }
        if [&self.prefix, &self.extra]
            .iter()
            .any(|s| s.chars().any(char::is_control))
        {
            return Err("固定规则和结尾不能包含控制字符或换行".into());
        }
        let fixed_length = self.prefix.chars().count() + self.extra.chars().count();
        if fixed_length > 128 {
            return Err("固定前缀和结尾规则合计不能超过 128 个字符".into());
        }
        if !(3..=128).contains(&self.length) {
            return Err("网址字段长度需在 3–128 个字符之间".into());
        }
        if self.source == UrlSource::Domain && self.url.trim().is_empty() && !self.extra.is_empty()
        {
            return Ok(()); // no URL-dependent part when the rule is already complete
        }
        if fixed_length + self.length > 128 {
            return Err("密码总长度不能超过 128 个字符".into());
        }
        Ok(())
    }
}

/// Parse an actual web address, never interpolate a raw `url:` string into
/// a password. Only public DNS-style labels (or an IPv4 address) are used.
pub fn normalize_domain(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("请先填写网址，或直接使用随机强密码".into());
    }
    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let parsed =
        url::Url::parse(&candidate).map_err(|_| "网址格式无效，请输入完整网址".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("仅支持 http 或 https 的网址".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return Err("网址请不要包含登录信息、端口或其他非网址字符".into());
    }
    let host = parsed
        .host_str()
        .ok_or("网址缺少域名")?
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let ascii = if host.chars().all(|c| c.is_ascii()) {
        host
    } else {
        unicode_to_ascii_domain(&host)?
    };
    if ascii.len() > 253 || !ascii.contains('.') || ascii.starts_with('.') {
        return Err("请输入包含域名的有效网址（如 https://github.com）".into());
    }
    if !ascii.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
            && !label.starts_with('-')
            && !label.ends_with('-')
    }) {
        return Err("网址域名中仅支持字母、数字和连字符".into());
    }
    Ok(ascii)
}

fn unicode_to_ascii_domain(host: &str) -> Result<String, String> {
    host.split('.')
        .map(|label| {
            if label.is_ascii() {
                return Ok(label.to_owned());
            }
            // IDNA is bundled with url; don't add a second parsing crate just
            // for the rare non-ASCII branch on Windows with limited locale APIs.
            url::Host::parse(label)
                .ok()
                .and_then(|h| match h {
                    url::Host::Domain(s) => Some(s),
                    _ => None,
                })
                .ok_or_else(|| "无法识别该国际域名，请改用标准网址".to_string())
        })
        .collect::<Result<Vec<_>, _>>()
        .map(|labels| labels.join("."))
}

pub fn generate_pattern(options: &PatternOptions) -> Result<GeneratedSecret, String> {
    options.validate()?;
    let fixed_only = options.source == UrlSource::Domain
        && options.url.trim().is_empty()
        && !options.extra.is_empty();
    let mut result: Vec<char> = Vec::new();
    if fixed_only {
        result.extend(options.prefix.chars());
        result.extend(options.extra.chars());
    } else {
        let host = normalize_domain(&options.url)?;
        let source = pattern_source(options, &host);
        let mut component: Vec<char> = source
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .map(|c| {
                if options.avoid_ambiguous {
                    match c {
                        '0' | 'O' | 'o' => 'X',
                        '1' | 'l' | 'I' | '|' => 'A',
                        _ => c,
                    }
                } else {
                    c
                }
            })
            .collect();
        if options.length < 3 {
            return Err("网址字段的长度至少为 3".into());
        }
        component.truncate(options.length);
        // A hyphen is a symbol. Under the no-symbol policy use a safe letter
        // for deterministic padding instead of emitting punctuation.
        let pad = if options.policy.forbid_symbols {
            'X'
        } else {
            '-'
        };
        component.resize(options.length, pad);
        result.extend(options.prefix.chars());
        result.extend(component);
        result.extend(options.extra.chars());
    }
    apply_pattern_policy(&mut result, &options.policy)?;
    Ok(result.into_iter().collect::<String>().into())
}

fn apply_pattern_policy(result: &mut Vec<char>, policy: &PatternPolicy) -> Result<(), String> {
    if policy.forbid_symbols {
        result.retain(|c| c.is_ascii_alphanumeric());
    }
    if result.is_empty() {
        return Err("当前字符要求下没有可用的字母或数字，请修改前缀、网址或结尾规则后重试".into());
    }
    let positions: Vec<usize> = result
        .iter()
        .enumerate()
        .filter(|(_, c)| c.is_ascii_alphabetic())
        .map(|(i, _)| i)
        .collect();
    let has_upper = positions.iter().any(|&i| result[i].is_ascii_uppercase());
    let has_lower = positions.iter().any(|&i| result[i].is_ascii_lowercase());
    if policy.require_upper && policy.require_lower {
        if positions.len() < 2 {
            return Err(
                "同时要求大写和小写字母时，规律结果至少需要两个英文字母；请调整前缀、网址或结尾规则"
                    .into(),
            );
        }
        if !has_upper {
            // All existing letters are lowercase (positions >= 2).
            let i = *positions.last().unwrap();
            result[i] = result[i].to_ascii_uppercase();
        }
        if !has_lower {
            // Either originally all upper or we just uppercased one of >= 2
            // letters. Lowercase a different position so both cases remain.
            let i = positions
                .iter()
                .copied()
                .find(|&i| result[i].is_ascii_uppercase())
                .unwrap();
            let other = positions.iter().copied().find(|&j| j != i).unwrap();
            if !result[other].is_ascii_lowercase() {
                result[i] = result[i].to_ascii_lowercase();
                result[other] = result[other].to_ascii_uppercase();
            }
        }
    } else if policy.require_upper && !has_upper {
        let Some(&i) = positions.first() else {
            return Err(
                "规律结果没有英文字母，无法满足必须包含大写字母的要求；请在前缀或结尾加入字母"
                    .into(),
            );
        };
        result[i] = result[i].to_ascii_uppercase();
    } else if policy.require_lower && !has_lower {
        let Some(&i) = positions.first() else {
            return Err(
                "规律结果没有英文字母，无法满足必须包含小写字母的要求；请在前缀或结尾加入字母"
                    .into(),
            );
        };
        result[i] = result[i].to_ascii_lowercase();
    }
    if policy.require_upper && !result.iter().any(|c| c.is_ascii_uppercase()) {
        return Err("当前规律结果无法满足必须包含大写字母的要求".into());
    }
    if policy.require_lower && !result.iter().any(|c| c.is_ascii_lowercase()) {
        return Err("当前规律结果无法满足必须包含小写字母的要求".into());
    }
    if policy.forbid_symbols && !result.iter().all(|c| c.is_ascii_alphanumeric()) {
        return Err("当前规律结果仍包含特殊符号，请修改规则".into());
    }
    Ok(())
}

/// A best-effort registrable label for common two-level public suffixes. This
/// intentionally never reaches the network; unusual suffixes fall back to the
/// final two DNS labels.
fn registrable_base(host: &str) -> &str {
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() <= 2 {
        return host;
    }
    let second = labels[labels.len() - 2];
    let top = labels[labels.len() - 1];
    let multi = matches!(
        (top, second),
        ("uk", "co" | "org" | "ac" | "gov")
            | ("cn", "com" | "net" | "org" | "gov")
            | ("hk", "com" | "org" | "edu" | "gov")
            | ("tw", "com" | "org" | "edu" | "gov")
            | ("jp", "co" | "ne" | "ac" | "or")
            | ("au", "com" | "net" | "org" | "edu")
            | ("nz", "co" | "net" | "org")
            | ("br", "com" | "net" | "org")
            | ("in", "co" | "net" | "org")
            | ("kr", "co" | "or" | "ne")
            | ("sg", "com" | "org" | "edu")
            | ("za", "co" | "org")
            | ("mx", "com" | "org")
            | ("ar", "com" | "org")
            | ("tr", "com" | "org")
    );
    let suffix_labels = if multi { 2 } else { 1 };
    if labels.len() <= suffix_labels + 1 {
        return host;
    }
    host.match_indices('.')
        .rev()
        .nth(suffix_labels)
        .map_or(host, |(i, _)| &host[i + 1..])
}

fn pattern_source(options: &PatternOptions, host: &str) -> String {
    match options.source {
        UrlSource::Domain => registrable_base(host)
            .split('.')
            .next()
            .unwrap_or("")
            .to_owned(),
        UrlSource::Host => host.to_owned(),
        UrlSource::Subdomain => {
            let labels: Vec<&str> = host.split('.').collect();
            let base_labels = registrable_base(host).split('.').count();
            if labels.len() > base_labels {
                labels[..labels.len() - base_labels]
                    .last()
                    .copied()
                    .unwrap_or("www")
                    .to_owned()
            } else {
                "www".to_owned()
            }
        }
        UrlSource::Base => registrable_base(host).to_owned(),
        UrlSource::Extension => host.rsplit('.').next().unwrap_or("").to_owned(),
        UrlSource::Path => {
            let raw = options.url.trim();
            let candidate = if raw.contains("://") {
                raw.to_owned()
            } else {
                format!("https://{raw}")
            };
            url::Url::parse(&candidate)
                .ok()
                .and_then(|u| {
                    u.path_segments()
                        .and_then(|mut p| p.next())
                        .map(str::to_owned)
                })
                .unwrap_or_default()
        }
    }
}

#[doc(hidden)]
pub fn random_entropy_bits(options: &RandomOptions) -> f64 {
    // Exact log2 of the number of length-n strings that contain every selected
    // character class at least once, weighted by the size of each class.
    let groups = options.groups();
    let n = options.length;
    let mut count = vec![[0.0_f64; 16]; n + 1];
    count[0][0] = 1.0;
    for len in 0..n {
        for mask in 0..16 {
            for (i, group) in groups.iter().enumerate() {
                count[len + 1][mask | (1 << i)] += count[len][mask] * group.len() as f64;
            }
        }
    }
    let full = (1usize << groups.len()).saturating_sub(1);
    count[n][full].log2()
}

pub fn pattern_entropy_bits(options: &PatternOptions) -> Result<f64, String> {
    options.validate()?;
    if options.source == UrlSource::Domain
        && options.url.trim().is_empty()
        && !options.extra.is_empty()
    {
        return Ok(0.0);
    }
    let host = normalize_domain(&options.url)?;
    let count = pattern_source(options, &host)
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .count();
    let bits_per_domain_char = if options.avoid_ambiguous {
        (36.0_f64).log2() - (4.0_f64).log2()
    } else {
        (36.0_f64).log2()
    };
    Ok((count.min(options.length) as f64 * bits_per_domain_char).min(128.0))
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture {
        queue: Vec<u64>,
        state: u64,
    }
    impl Fixture {
        fn new(queue: Vec<u64>) -> Self {
            Self {
                queue,
                state: 0x0123_4567_89ab_cdef,
            }
        }
    }
    impl RngCore for Fixture {
        fn next_u32(&mut self) -> u32 {
            self.next_u64() as u32
        }
        fn next_u64(&mut self) -> u64 {
            if !self.queue.is_empty() {
                return self.queue.remove(0);
            }
            self.state = self.state.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = self.state;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            z ^ (z >> 31)
        }
        fn fill_bytes(&mut self, dest: &mut [u8]) {
            self.try_fill_bytes(dest).unwrap()
        }
        fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), rand_core::Error> {
            for chunk in dest.chunks_mut(8) {
                let n = self.next_u64().to_le_bytes();
                chunk.copy_from_slice(&n[..chunk.len()]);
            }
            Ok(())
        }
    }
    fn opts() -> RandomOptions {
        RandomOptions::default()
    }
    fn pattern() -> PatternOptions {
        PatternOptions {
            prefix: "Nest-".into(),
            url: "https://login.github.com/profile/reset?key=ignored".into(),
            length: 6,
            source: UrlSource::Domain,
            avoid_ambiguous: true,
            extra: "!".into(),
            policy: PatternPolicy::default(),
        }
    }
    #[test]
    fn rejects_invalid_random_options_and_preserves_length() {
        assert!(RandomOptions {
            upper: false,
            lower: false,
            digits: false,
            symbols: false,
            ..opts()
        }
        .validate()
        .is_err());
        assert!(RandomOptions {
            length: 7,
            ..opts()
        }
        .validate()
        .is_err());
        assert!(RandomOptions {
            length: 129,
            ..opts()
        }
        .validate()
        .is_err());
        assert!(RandomOptions {
            length: 3,
            ..opts()
        }
        .validate()
        .is_err());
        assert!(RandomOptions {
            upper: false,
            lower: false,
            digits: false,
            symbols: false,
            ..opts()
        }
        .validate()
        .is_err());
        for length in [8, 10, 17, 20, 64, 128] {
            let generated = generate_random(&RandomOptions { length, ..opts() }).unwrap();
            let text = generated.expose();
            assert_eq!(text.chars().count(), length);
            assert!(text.chars().any(|c| c.is_ascii_uppercase()));
            assert!(text.chars().any(|c| c.is_ascii_lowercase()));
            assert!(text.chars().any(|c| c.is_ascii_digit()));
            assert!(text
                .chars()
                .any(|c| RandomOptions::SYMBOLS.contains(&(c as u8))));
        }
    }
    #[test]
    fn random_uses_all_classes_and_is_reproducible_for_fixed_seed() {
        let options = RandomOptions {
            upper: true,
            lower: true,
            digits: true,
            symbols: true,
            length: 8,
        };
        let value = generate_random_with(&options, Fixture::new(vec![])).unwrap();
        let text = value.expose();
        assert_eq!(text.chars().count(), 8);
        assert!(text.chars().any(|c| c.is_ascii_uppercase()));
        assert!(text.chars().any(|c| c.is_ascii_lowercase()));
        assert!(text.chars().any(|c| c.is_ascii_digit()));
        assert!(text
            .chars()
            .any(|c| RandomOptions::SYMBOLS.contains(&(c as u8))));
        assert_eq!(
            text,
            generate_random_with(&options, Fixture::new(vec![]))
                .unwrap()
                .expose()
        );
    }
    #[test]
    fn unbiased_draw_rejects_values_in_uneven_tail_of_u64() {
        let total = 1_u128 << 64;
        let bound = 62_u128;
        let zone = total - total % bound;
        assert!(zone < total);
        let high = (zone + 5) as u64;
        let good = 17_u64;
        let mut rng = Fixture::new(vec![high, good]);
        assert_eq!(
            random_below(&mut rng, bound as usize).unwrap(),
            (good as u128 % bound) as usize
        );
    }
    #[test]
    fn entropy_is_exact_for_uniform_random_sampling() {
        let lower = RandomOptions {
            length: 8,
            upper: false,
            lower: true,
            digits: false,
            symbols: false,
        };
        let bits = random_entropy_bits(&lower);
        assert!((bits - 8.0 * (26.0_f64).log2()).abs() < 1e-9);
        let all = RandomOptions::default();
        let bits = random_entropy_bits(&all);
        assert!(bits > 120.0 && bits <= 20.0 * (82.0_f64).log2());
        for length in [8, 20, 128] {
            assert!(random_entropy_bits(&RandomOptions {
                length,
                ..all.clone()
            })
            .is_finite());
        }
    }
    #[test]
    fn seeded_determinism_is_repeatable_for_pattern() {
        let value = generate_pattern(&pattern()).unwrap();
        assert_eq!(
            value.expose(),
            generate_pattern(&pattern()).unwrap().expose()
        );
        assert_eq!(value.expose(), "Nest-github!");
        assert!(!value.expose().to_ascii_lowercase().contains("key"));
    }
    #[test]
    fn source_components_use_normalized_host_only() {
        let mut p = pattern();
        p.extra.clear();
        p.avoid_ambiguous = false;
        p.length = 16;
        assert_eq!(
            generate_pattern(&p).unwrap().expose(),
            "Nest-github----------"
        );
        p.source = UrlSource::Base;
        assert_eq!(
            generate_pattern(&p).unwrap().expose(),
            "Nest-githubcom-------"
        );
        p.source = UrlSource::Subdomain;
        assert_eq!(
            generate_pattern(&p).unwrap().expose(),
            "Nest-login-----------"
        );
        p.source = UrlSource::Host;
        assert_eq!(
            generate_pattern(&p).unwrap().expose(),
            "Nest-logingithubcom--"
        );
        p.source = UrlSource::Path;
        assert_eq!(
            generate_pattern(&p).unwrap().expose(),
            "Nest-profile---------"
        );
        p.source = UrlSource::Domain;
        p.url = "login.www.example.co.uk".into();
        assert_eq!(
            generate_pattern(&p).unwrap().expose(),
            "Nest-example---------"
        );
        p.avoid_ambiguous = true;
        p.url = "http://login.example.com".into();
        p.length = 6;
        assert_eq!(generate_pattern(&p).unwrap().expose(), "Nest-exampA");
        p.url = "example.com/account/reset?token=query-is-ignored#secret-fragment".into();
        p.source = UrlSource::Path;
        assert_eq!(generate_pattern(&p).unwrap().expose(), "Nest-accXun");
        p.source = UrlSource::Domain;
        assert_eq!(generate_pattern(&p).unwrap().expose(), "Nest-exampA");
    }
    #[test]
    fn invalid_or_non_url_rules_fail_without_echoing_secrets() {
        for value in [
            "",
            "not a url",
            "ftp://example.com",
            "foo://example.com",
            "localhost",
            "https://u:very-secret@host",
        ] {
            let mut p = pattern();
            p.extra.clear();
            p.url = value.into();
            let error = generate_pattern(&p).err().expect("reject invalid source");
            assert!(!error.contains("secret"));
        }
        let mut p = pattern();
        p.prefix = String::new();
        p.extra = String::new();
        assert!(generate_pattern(&p).is_err());
        p.extra = "!!!".into();
        p.length = 2;
        assert!(generate_pattern(&p).is_err());
        p.length = 6;
        assert_eq!(generate_pattern(&p).unwrap().expose(), "github!!!");
        p.extra = "WWW-".into();
        assert_eq!(generate_pattern(&p).unwrap().expose(), "githubWWW-");
        p.extra = "文A文".into();
        assert_eq!(generate_pattern(&p).unwrap().expose(), "github文A文");
        p.extra = "固定!".into();
        p.url.clear();
        assert_eq!(generate_pattern(&p).unwrap().expose(), "固定!");
        p.prefix = "Nest-".into();
        assert_eq!(generate_pattern(&p).unwrap().expose(), "Nest-固定!");
        p.prefix = "x".repeat(122);
        p.url = "github.com".into();
        assert!(generate_pattern(&p).is_err());
    }

    #[test]
    fn pattern_policy_requires_both_cases_and_forbids_symbols() {
        let mut p = pattern();
        p.prefix = "abc-".into();
        p.extra = "!".into();
        p.length = 6;
        p.policy = PatternPolicy {
            require_upper: true,
            require_lower: true,
            forbid_symbols: true,
        };
        let generated = generate_pattern(&p).unwrap();
        let text = generated.expose();
        assert_eq!(text, "abcgithuB");
        assert!(text.chars().any(|c| c.is_ascii_uppercase()));
        assert!(text.chars().any(|c| c.is_ascii_lowercase()));
        assert!(text.chars().all(|c| c.is_ascii_alphanumeric()));
        // Determinism is preserved under a policy.
        assert_eq!(generate_pattern(&p).unwrap().expose(), text);

        // Padding is alphanumeric too; no hidden hyphen is emitted.
        p.prefix = "Ab".into();
        p.extra.clear();
        p.url = "1.com".into();
        p.length = 8;
        let padded = generate_pattern(&p).unwrap();
        assert_eq!(padded.expose(), "AbAXXXXXXX");
        assert!(padded.expose().chars().all(|c| c.is_ascii_alphanumeric()));

        // A single letter cannot simultaneously provide both cases.
        p.prefix = "A-".into();
        p.url = "222.com".into();
        p.length = 3;
        assert!(generate_pattern(&p).is_err());
        // Without the dual-case requirement the same rule is fine.
        p.policy.require_lower = false;
        p.policy.require_upper = true;
        assert_eq!(generate_pattern(&p).unwrap().expose(), "A222");

        // Non-symbol policy also works for fixed-only rules and strips marks.
        p.prefix = "Nest-固定!".into();
        p.extra = "!".into();
        p.url.clear();
        p.policy.require_lower = true;
        assert_eq!(generate_pattern(&p).unwrap().expose(), "Nest");

        // Default policy is byte-for-byte compatible with old remembered forms.
        let legacy = PatternPolicy::default();
        assert!(!legacy.require_upper && !legacy.require_lower && !legacy.forbid_symbols);
    }

    #[test]
    fn random_policy_can_forbid_symbols_and_guarantee_both_cases() {
        let policy = RandomOptions {
            length: 12,
            upper: true,
            lower: true,
            digits: true,
            symbols: false,
        };
        policy.validate().unwrap();
        for _ in 0..40 {
            let generated = generate_random(&policy).unwrap();
            let text = generated.expose();
            assert_eq!(text.chars().count(), 12);
            assert!(text.chars().any(|c| c.is_ascii_uppercase()));
            assert!(text.chars().any(|c| c.is_ascii_lowercase()));
            assert!(text.chars().any(|c| c.is_ascii_digit()));
            assert!(text.chars().all(|c| c.is_ascii_alphanumeric()));
            assert!(!text
                .chars()
                .any(|c| RandomOptions::SYMBOLS.contains(&(c as u8))));
        }
        // Uppercase + lowercase only is also supported and still guaranteed.
        let letters = RandomOptions {
            length: 8,
            upper: true,
            lower: true,
            digits: false,
            symbols: false,
        };
        letters.validate().unwrap();
        let generated = generate_random(&letters).unwrap();
        assert!(generated.expose().chars().all(|c| c.is_ascii_alphabetic()));
        assert!(generated.expose().chars().any(|c| c.is_ascii_uppercase()));
        assert!(generated.expose().chars().any(|c| c.is_ascii_lowercase()));
    }
}
