//! X-Ray relationship labels and character descriptions written by an AI
//! model the reader chooses: Claude (Anthropic) or DeepSeek. The reader's own
//! API key is kept in the Windows Credential Manager, never in the database.
//!
//! Only short passages from the part of the book already read are sent: for
//! each pair, a few stretches where both people appear; for each person, a
//! few where they appear.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const ANTHROPIC_URL: &str = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_COUNT_URL: &str = "https://api.anthropic.com/v1/messages/count_tokens";
const ANTHROPIC_VERSION: &str = "2026-10-21";
const ANTHROPIC_FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";
const CLAUDE_MODEL: &str = "claude-opus-5-5";
/// USD per million tokens (input, output) for Claude Opus 5.5.
const CLAUDE_PRICE: (f64, f64) = (4.0, 20.0);
const DEEPSEEK_URL: &str = "https://api.deepseek.com/chat/completions";
const DEEPSEEK_MODEL: &str = "deepseek-flash";
/// USD per million tokens (input, output) for DeepSeek Flash at peak hours
/// (off-peak is half), so the estimate never comes in low.
const DEEPSEEK_PRICE: (f64, f64) = (0.30, 1.20);

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Anthropic,
    Deepseek,
}

fn account(p: Provider) -> &'static str {
    match p {
        Provider::Anthropic => "ai-key-anthropic",
        Provider::Deepseek => "ai-key-deepseek",
    }
}

/// Windows Credential Manager on desktop, the Keystore-backed SecureStore on
/// Android (the keyring crate has no Android backend and silently falls back
/// to an in-memory mock there, so a saved key vanished at once).
fn load_key(p: Provider) -> Result<Option<String>, String> {
    crate::creds::secret_get(account(p))
}

/// The end of a key, enough to recognise it.
fn hint(key: &str) -> String {
    let tail: String = key.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
    format!("…{tail}")
}

#[derive(Serialize)]
pub struct KeyStatus {
    pub anthropic: Option<String>,
    pub deepseek: Option<String>,
}

#[tauri::command]
pub fn ai_key_status() -> Result<KeyStatus, String> {
    Ok(KeyStatus {
        anthropic: load_key(Provider::Anthropic)?.map(|k| hint(&k)),
        deepseek: load_key(Provider::Deepseek)?.map(|k| hint(&k)),
    })
}

#[tauri::command]
pub fn ai_key_set(provider: Provider, key: String) -> Result<String, String> {
    let key = key.trim().to_string();
    if key.len() < 20 || key.len() > 400 || key.chars().any(char::is_whitespace) {
        return Err("bad key".into());
    }
    crate::creds::secret_put(account(provider), &key)?;
    Ok(hint(&key))
}

#[tauri::command]
pub fn ai_key_clear(provider: Provider) -> Result<(), String> {
    crate::creds::secret_remove(account(provider))
}

// ---- Request ------------------------------------------------------------------

#[derive(Deserialize)]
pub struct Person {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub previous: Option<String>,
    #[serde(default)]
    pub passages: Vec<String>,
    /// They say "tôi" / "I" in some of the passages (their diary, their letters).
    #[serde(default)]
    pub tells: bool,
}

#[derive(Deserialize)]
pub struct Pair {
    pub id: String,
    pub a: String,
    pub b: String,
    /// Who each of the two is (their description from the people step).
    #[serde(default)]
    pub about_a: Option<String>,
    #[serde(default)]
    pub about_b: Option<String>,
    #[serde(default)]
    pub tells_a: bool,
    #[serde(default)]
    pub tells_b: bool,
    #[serde(default)]
    pub previous: Option<String>,
    #[serde(default)]
    pub passages: Vec<String>,
}

/// A part of a first-person book: who says "tôi" in it?
#[derive(Deserialize)]
pub struct VoiceItem {
    pub id: String,
    /// The end of the text just before the part.
    #[serde(default)]
    pub before: String,
    /// How the part starts.
    #[serde(default)]
    pub opening: String,
    /// Sentences where its narration says "tôi" / "I".
    #[serde(default)]
    pub passages: Vec<String>,
}

/// A name to say the type of (person, place, organisation or thing).
#[derive(Deserialize)]
pub struct NameItem {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub passages: Vec<String>,
}

/// Everyone on the map, so `same_as` can point at someone not in this batch.
#[derive(Deserialize)]
pub struct RosterItem {
    pub id: String,
    pub name: String,
}

#[derive(Deserialize)]
pub struct XrayJob {
    pub title: String,
    /// Language to write in: "vi" or "en".
    pub lang: String,
    #[serde(default)]
    pub people: Vec<Person>,
    #[serde(default)]
    pub pairs: Vec<Pair>,
    #[serde(default)]
    pub names: Vec<NameItem>,
    #[serde(default)]
    pub voices: Vec<VoiceItem>,
    #[serde(default)]
    pub roster: Vec<RosterItem>,
}

/// The instructions, with only the parts the job asks for (names, people,
/// pairs): a model told about one task at a time mixes them up less.
fn system_prompt(job: &XrayJob) -> String {
    let vi = job.lang.starts_with("vi");
    let language = if vi { "Vietnamese" } else { "English" };
    // Examples only in the language wanted, so the model is not drawn to the other.
    let bully = if vi { "cấp trên – nhân viên, hay chèn ép" } else { "boss – employee, a bully to him" };
    let examples = if vi {
        "\"cha – con\", \"vợ – chồng\", \"sếp – nhân viên\", \"đồng nghiệp\", \"bạn học cũ\", \"thầy – trò\", \"luật sư – thân chủ\", \"người yêu\", \"kẻ thù\""
    } else {
        "\"father – son\", \"husband – wife\", \"boss – employee\", \"colleagues\", \"old classmates\", \"teacher – pupil\", \"lawyer – client\", \"lovers\", \"enemies\""
    };
    let (narrator, me, kin) = if vi { ("\"Tôi (người kể)\"", "tôi", "\"Bố tôi\"") } else { ("\"I (narrator)\"", "I", "\"My father\"") };
    let (caption, group) = if vi {
        ("\"cha của Elizabeth\", \"luật sư của công ty\"", "\"gia đình Holmes\", \"ban giám đốc\", \"phe nổi dậy\"")
    } else {
        ("\"Elizabeth's father\", \"the company's lawyer\"", "\"the Holmes family\", \"the board\", \"the rebels\"")
    };
    let mut s = format!(
        "You help a reader keep track of the people in a book they are reading. The reader reads in \
{language}: write every description, label, detail and caption in {language} only, whatever language the passages, \
names or earlier notes are in (keep names as the book writes them). You are given short \
passages from the part of the book they have already read. Base everything only on these passages: do not \
use what you may know about the book, and never hint at anything that happens later. Every item comes with its \
own passages: judge it from those (a pair also from what is said about its two people), never from another item's.

{narrator} stands for the book's narrator: whoever says \"{me}\" in the narration of a passage. A book can hand the \
narration to someone else for a while (a diary, letters, a story told inside the story); then \"{me}\" is that \
person, so judge from each passage who it is.
"
    );
    if !job.names.is_empty() {
        s += "
NAMES lists names found in the book. For each, give `type`, what it is in this book, judging from its passages: \
\"person\" (a character: someone who acts, speaks or is spoken of as a person, even when only mentioned; also a \
named animal that acts like one), \"place\" (a country, region, city, street, building or other location), \
\"org\" (a company, institution, school or university as a body, newspaper, team, party, army or other named \
group), or \"term\" (anything else: a product or device, a ship, an event, a holiday, a day or month, a god or \
saint called on, a word that is not a name, or a piece of a longer name).
";
    }
    if !job.voices.is_empty() {
        s += &format!(
            "
VOICES lists the parts of a book told in the first person, in book order: the end of the text just before each \
part (Before), how it starts (Opening) and sentences where its narration says \"{me}\". For each part give \
`speaker`, who says \"{me}\" in that part's narration: \"narrator\" for the book's own narrator (the one who \
tells the first parts), the id (from ALL PEOPLE) of a listed person who tells this part (their diary, their \
letters, a story they tell that takes over the narration), or \"other\" for someone not listed. A narrator who \
only reads out or quotes a few lines of someone else is still the narrator. When unsure, \"narrator\".
"
        );
    }
    if !job.people.is_empty() {
        s += &format!(
            "
For each person in PEOPLE, write `description`: one or two sentences on who they are and their part in the story \
so far: what they do, and how they are tied to the others. If an earlier description is given, update it with what \
the new passages add. \
Also give `same_as`: the id (from ALL PEOPLE) of a different listed name that is the very same person, or an \
empty string. Use it when the passages make it clear, for example the book's narrator (listed as {narrator}) \
and the name others call the narrator by, or someone the narrator calls {kin} and that person's own name. \
Never guess.
Give `role`: how much they matter to the story so far: \"main\" (the story is about them), \"supporting\" \
(they take part in it), \"minor\" (named in passing, only giving information) or \"not_a_character\" (not a \
person in the story: a company, a product, a place, or the book's author or translator). \
Give `caption`: who they are in at most six words, for a line under their name (for example {caption}), or an \
empty string if the passages do not say. Give `group`: the family, organisation or side they belong to in the \
story, in two to four words (for example {group}), the same words for everyone in it, or an empty string.
"
        );
    }
    if !job.pairs.is_empty() {
        s += &format!(
            "
PAIRS lists two people who appear together, what is known about each (the Who lines) and passages where both \
appear. For each pair:
- `a` and `b`: copy the pair's two names exactly as given.
- `kind`: \"family\" (kin, husband and wife, in-laws), \"love\" (lovers, sweethearts, one in love with the \
other, not a married couple), \"work\" (boss \
and staff, colleagues, business partners, lawyer and client, doctor and patient, master and servant), \"school\" \
(classmates, teacher and pupil), \"friends\", \"conflict\" (enemies, rivals, one harming, cheating or suing the \
other), \"same_person\" (both names are the same person), \"acquaintances\" (they know each other and no more is \
shown) or \"unclear\" (the passages do not show how they are connected).
- `label`: the tie in a few words, naming both sides when they differ, the first person's side first (for \
example {examples}). Say only what the passages or the Who lines state or clearly show; never guess kinship or \
romance. Name the lasting tie first (kin, marriage, love, work, school, friendship) and give `kind` for it; how \
they treat each other comes after it, only if it matters (for example \"{bully}\"), never in its place. When \
they are tied in more than one way (a boss who is also an old classmate), name the one the story shows most first.
- `detail`: one short sentence explaining it, about these two only.
- `evidence`: a short quote, one sentence or less, copied exactly, character for character, from this pair's own \
passages, that shows the tie; use \"…\" only to leave words out.
If `kind` is \"unclear\", leave `label`, `detail` and `evidence` empty. If an earlier label is given, check it \
against the passages and the Who lines, and keep it only if they support it.
"
        );
    }
    s += &format!("\nEverything you write is in {language}; never mix languages. Use each `id` exactly as given. Reply with JSON only.");
    s
}

fn user_prompt(job: &XrayJob) -> String {
    let me = if job.lang.starts_with("vi") { "tôi" } else { "I" };
    let mut s = format!("Book: {}\n", job.title);
    if !job.roster.is_empty() {
        s += "\nALL PEOPLE (ids for same_as)\n";
        for r in &job.roster {
            s += &format!("{}: {}\n", r.id, r.name);
        }
    }
    if !job.people.is_empty() {
        s += "\nPEOPLE\n";
    }
    for p in &job.people {
        s += &format!("\n[id: {}] {}", p.id, p.name);
        if !p.aliases.is_empty() {
            s += &format!(" (also: {})", p.aliases.join(", "));
        }
        s += "\n";
        if p.tells {
            s += &format!("In some passages {} is the one who says \"{me}\".\n", p.name);
        }
        if let Some(prev) = &p.previous {
            s += &format!("Earlier description: {prev}\n");
        }
        for (i, t) in p.passages.iter().enumerate() {
            s += &format!("Passage {}: {}\n", i + 1, t);
        }
    }
    if !job.pairs.is_empty() {
        s += "\nPAIRS\n";
    }
    for p in &job.pairs {
        s += &format!("\n[id: {}] {} & {}\n", p.id, p.a, p.b);
        for (name, about, tells) in [(&p.a, &p.about_a, p.tells_a), (&p.b, &p.about_b, p.tells_b)] {
            if let Some(about) = about.as_deref().filter(|t| !t.trim().is_empty()) {
                s += &format!("Who {name}: {about}\n");
            }
            if tells {
                s += &format!("In some passages {name} is the one who says \"{me}\".\n");
            }
        }
        if let Some(prev) = &p.previous {
            s += &format!("Earlier label: {prev}\n");
        }
        for (i, t) in p.passages.iter().enumerate() {
            s += &format!("Passage {}: {}\n", i + 1, t);
        }
    }
    if !job.voices.is_empty() {
        s += "\nVOICES (in book order)\n";
    }
    for v in &job.voices {
        s += &format!("\n[id: {}]\n", v.id);
        if !v.before.is_empty() {
            s += &format!("Before: …{}\n", v.before);
        }
        s += &format!("Opening: {}…\n", v.opening);
        for (i, t) in v.passages.iter().enumerate() {
            s += &format!("Passage {}: {}\n", i + 1, t);
        }
    }
    if !job.names.is_empty() {
        s += "\nNAMES\n";
    }
    for n in &job.names {
        s += &format!("\n[id: {}] {}\n", n.id, n.name);
        for (i, t) in n.passages.iter().enumerate() {
            s += &format!("Passage {}: {}\n", i + 1, t);
        }
    }
    s
}

const KINDS: [&str; 9] = ["family", "love", "work", "school", "friends", "conflict", "same_person", "acquaintances", "unclear"];

fn schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["names", "voices", "people", "pairs"],
        "properties": {
            "voices": { "type": "array", "items": {
                "type": "object", "additionalProperties": false, "required": ["id", "speaker"],
                "properties": { "id": { "type": "string" }, "speaker": { "type": "string" } }
            }},
            "names": { "type": "array", "items": {
                "type": "object", "additionalProperties": false, "required": ["id", "type"],
                "properties": {
                    "id": { "type": "string" },
                    "type": { "type": "string", "enum": ["person", "place", "org", "term"] }
                }
            }},
            "people": { "type": "array", "items": {
                "type": "object", "additionalProperties": false, "required": ["id", "description", "same_as", "role", "caption", "group"],
                "properties": {
                    "id": { "type": "string" }, "description": { "type": "string" }, "same_as": { "type": "string" },
                    "role": { "type": "string", "enum": ["main", "supporting", "minor", "not_a_character"] },
                    "caption": { "type": "string" }, "group": { "type": "string" }
                }
            }},
            "pairs": { "type": "array", "items": {
                "type": "object", "additionalProperties": false, "required": ["id", "a", "b", "kind", "label", "detail", "evidence"],
                "properties": {
                    "id": { "type": "string" }, "a": { "type": "string" }, "b": { "type": "string" },
                    "kind": { "type": "string", "enum": KINDS },
                    "label": { "type": "string" }, "detail": { "type": "string" }, "evidence": { "type": "string" }
                }
            }}
        }
    })
}

/// Rough output size: a type per name; a sentence or two, a role, a caption and
/// a group per person; a label, a sentence and a quote per pair; plus thinking.
fn output_guess(job: &XrayJob) -> u64 {
    300 + 12 * job.names.len() as u64 + 15 * job.voices.len() as u64 + 120 * job.people.len() as u64 + 130 * job.pairs.len() as u64
}

#[derive(Serialize)]
pub struct Estimate {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: f64,
    /// Input counted by the provider (Claude) rather than guessed from length.
    pub exact_input: bool,
    pub model: String,
}

fn cost(p: Provider, input: u64, output: u64) -> f64 {
    let (i, o) = match p {
        Provider::Anthropic => CLAUDE_PRICE,
        Provider::Deepseek => DEEPSEEK_PRICE,
    };
    (input as f64 * i + output as f64 * o) / 1_000_000.0
}

fn key_or_err(p: Provider) -> Result<String, String> {
    load_key(p)?.ok_or_else(|| "no_key".to_string())
}

async fn http_error(resp: reqwest::Response) -> String {
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    let msg = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|v| v.pointer("/error/message").and_then(Value::as_str).map(String::from))
        .unwrap_or_else(|| body.chars().take(200).collect());
    format!("HTTP {}: {msg}", status.as_u16())
}

/// What a run would send and roughly cost.
#[tauri::command]
pub async fn xray_ai_estimate(provider: Provider, job: XrayJob) -> Result<Estimate, String> {
    let system = system_prompt(&job);
    let user = user_prompt(&job);
    let output = output_guess(&job);
    let (input, exact) = match provider {
        Provider::Anthropic => {
            let key = key_or_err(provider)?;
            let resp = reqwest::Client::new()
                .post(ANTHROPIC_COUNT_URL)
                .header("x-api-key", key)
                .header("anthropic-version", ANTHROPIC_VERSION)
                .json(&json!({
                    "model": CLAUDE_MODEL,
                    "system": system,
                    "messages": [{ "role": "user", "content": user }],
                }))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                return Err(http_error(resp).await);
            }
            let v: Value = resp.json().await.map_err(|e| e.to_string())?;
            (v.get("input_tokens").and_then(Value::as_u64).unwrap_or(0), true)
        }
        // No counting endpoint: about 3 characters per token for mixed
        // Vietnamese/English text, rounded up.
        Provider::Deepseek => (((system.chars().count() + user.chars().count()) as u64).div_ceil(3), false),
    };
    Ok(Estimate {
        input_tokens: input,
        output_tokens: output * if provider == Provider::Anthropic { 2 } else { 1 },
        cost_usd: cost(provider, input, output * if provider == Provider::Anthropic { 2 } else { 1 }),
        exact_input: exact,
        model: match provider {
            Provider::Anthropic => CLAUDE_MODEL.into(),
            Provider::Deepseek => DEEPSEEK_MODEL.into(),
        },
    })
}

#[derive(Serialize)]
pub struct AiResult {
    pub result: Value,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: f64,
    pub model: String,
}

/// Run one batch. The result is `{names: [{id, type}], people: [{id, description, same_as, role, caption, group}],
/// pairs: [{id, a, b, kind, label, detail, evidence}]}`; xrayAi.ts checks the pairs' quotes against their passages.
#[tauri::command]
pub async fn xray_ai_run(provider: Provider, job: XrayJob) -> Result<AiResult, String> {
    let key = key_or_err(provider)?;
    let system = system_prompt(&job);
    let user = user_prompt(&job);
    // Ties are read between the lines and repay thinking; saying what a name is
    // or who someone is does not, and thinking is most of the cost.
    // Telling a diary from its frame takes reasoning across parts too.
    let deep = !job.pairs.is_empty() || !job.voices.is_empty();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(600))
        .build()
        .map_err(|e| e.to_string())?;
    match provider {
        Provider::Anthropic => {
            let resp = client
                .post(ANTHROPIC_URL)
                .header("x-api-key", key)
                .header("anthropic-version", ANTHROPIC_VERSION)
                .header("anthropic-beta", ANTHROPIC_FALLBACK_BETA)
                .json(&json!({
                    "model": CLAUDE_MODEL,
                    "max_tokens": 16000,
                    "system": system,
                    "messages": [{ "role": "user", "content": user }],
                    "output_config": {
                        "effort": if deep { "medium" } else { "low" },
                        "format": { "type": "json_schema", "schema": schema() }
                    },
                    // On a safety decline, the API retries on a fallback model.
                    "fallbacks": "default",
                }))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                return Err(http_error(resp).await);
            }
            let v: Value = resp.json().await.map_err(|e| e.to_string())?;
            match v.get("stop_reason").and_then(Value::as_str) {
                Some("refusal") => return Err("refusal".into()),
                Some("max_tokens") => return Err("max_tokens".into()),
                _ => {}
            }
            let text: String = v
                .get("content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect();
            let result: Value = serde_json::from_str(&text).map_err(|e| format!("bad JSON: {e}"))?;
            let input = v.pointer("/usage/input_tokens").and_then(Value::as_u64).unwrap_or(0);
            let output = v.pointer("/usage/output_tokens").and_then(Value::as_u64).unwrap_or(0);
            Ok(AiResult {
                result,
                input_tokens: input,
                output_tokens: output,
                cost_usd: cost(provider, input, output),
                model: v.get("model").and_then(Value::as_str).unwrap_or(CLAUDE_MODEL).into(),
            })
        }
        Provider::Deepseek => {
            // JSON mode wants the word "json" and an example of the shape.
            let system = format!(
                "{system}\n\nReply with a json object shaped like: \
{{\"names\": [{{\"id\": \"n1\", \"type\": \"person\"}}], \
\"voices\": [{{\"id\": \"v1\", \"speaker\": \"narrator\"}}], \
\"people\": [{{\"id\": \"p1\", \"description\": \"...\", \"same_as\": \"\", \"role\": \"supporting\", \"caption\": \"...\", \"group\": \"\"}}], \
\"pairs\": [{{\"id\": \"r1\", \"a\": \"...\", \"b\": \"...\", \"kind\": \"work\", \"label\": \"...\", \"detail\": \"...\", \"evidence\": \"...\"}}]}}. \
Leave out none of the four lists (an empty list when there is nothing for it)."
            );
            let mut last_err = String::new();
            // Thinking for ties; JSON mode can come back blank, so a second
            // try goes without it.
            for think in [deep, false] {
                let resp = client
                    .post(DEEPSEEK_URL)
                    .bearer_auth(&key)
                    .json(&json!({
                        "model": DEEPSEEK_MODEL,
                        "max_tokens": 32000,
                        "thinking": { "type": if think { "enabled" } else { "disabled" } },
                        "response_format": { "type": "json_object" },
                        "messages": [
                            { "role": "system", "content": system },
                            { "role": "user", "content": user },
                        ],
                    }))
                    .send()
                    .await
                    .map_err(|e| e.to_string())?;
                if !resp.status().is_success() {
                    return Err(http_error(resp).await);
                }
                let v: Value = resp.json().await.map_err(|e| e.to_string())?;
                let text = v.pointer("/choices/0/message/content").and_then(Value::as_str).unwrap_or("").trim().to_string();
                if v.pointer("/choices/0/finish_reason").and_then(Value::as_str) == Some("length") {
                    return Err("max_tokens".into());
                }
                match serde_json::from_str::<Value>(&text) {
                    Ok(result) if !text.is_empty() => {
                        let input = v.pointer("/usage/prompt_tokens").and_then(Value::as_u64).unwrap_or(0);
                        let output = v.pointer("/usage/completion_tokens").and_then(Value::as_u64).unwrap_or(0);
                        return Ok(AiResult {
                            result,
                            input_tokens: input,
                            output_tokens: output,
                            cost_usd: cost(provider, input, output),
                            model: v.get("model").and_then(Value::as_str).unwrap_or(DEEPSEEK_MODEL).into(),
                        });
                    }
                    Ok(_) => last_err = "empty answer".into(),
                    Err(e) => last_err = format!("bad JSON: {e}"),
                }
            }
            Err(last_err)
        }
    }
}

// ---- Reader profile ---------------------------------------------------------------

/// Longest facts text accepted (they are a handful of numbers).
const PROFILE_FACTS_MAX: usize = 4000;
/// Longest sentence kept from the model.
const PROFILE_REPLY_MAX: usize = 500;

fn profile_system_prompt(lang: &str) -> String {
    let language = if lang.starts_with("vi") { "Vietnamese" } else { "English" };
    format!(
        "You write the short \"reading profile\" shown on a reader's statistics page. \
From the JSON facts about their reading, write at most 2 sentences in {language} only, \
addressing the reader as \"you\" in a warm, plain voice. Use only numbers and genres that appear in the facts; \
never invent anything, and leave out a fact that is null or zero. \
Fields: night_share and early_share are fractions of timed reading between 00:00-04:00 and 04:00-06:00; \
top_genre is the genre read most; trend_pct is the percent change against the previous period; \
avg_min_per_reading_day is minutes; fast_finishes counts books finished within a week of starting; \
period is week, month, year or all. Reply with the sentences only, no quotes, no list, no markdown."
    )
}

/// Rewrite the rule-based reader profile as one or two sentences in the
/// model's own words. `facts_json` is the `Persona` of the period plus its
/// kind and the localised name of the top genre; nothing else is sent.
#[tauri::command]
pub async fn stats_profile_ai(provider: Provider, facts_json: String, lang: String) -> Result<String, String> {
    if facts_json.len() > PROFILE_FACTS_MAX || serde_json::from_str::<Value>(&facts_json).is_err() {
        return Err("bad facts".into());
    }
    let key = key_or_err(provider)?;
    let system = profile_system_prompt(&lang);
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;
    let text = match provider {
        Provider::Anthropic => {
            let resp = client
                .post(ANTHROPIC_URL)
                .header("x-api-key", key)
                .header("anthropic-version", ANTHROPIC_VERSION)
                .header("anthropic-beta", ANTHROPIC_FALLBACK_BETA)
                .json(&json!({
                    "model": CLAUDE_MODEL,
                    "max_tokens": 400,
                    "system": system,
                    "messages": [{ "role": "user", "content": facts_json }],
                    "output_config": { "effort": "low" },
                    "fallbacks": "default",
                }))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                return Err(http_error(resp).await);
            }
            let v: Value = resp.json().await.map_err(|e| e.to_string())?;
            if v.get("stop_reason").and_then(Value::as_str) == Some("refusal") {
                return Err("refusal".into());
            }
            v.get("content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect::<String>()
        }
        Provider::Deepseek => {
            let resp = client
                .post(DEEPSEEK_URL)
                .bearer_auth(&key)
                .json(&json!({
                    "model": DEEPSEEK_MODEL,
                    "max_tokens": 400,
                    "thinking": { "type": "disabled" },
                    "messages": [
                        { "role": "system", "content": system },
                        { "role": "user", "content": facts_json },
                    ],
                }))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                return Err(http_error(resp).await);
            }
            let v: Value = resp.json().await.map_err(|e| e.to_string())?;
            v.pointer("/choices/0/message/content").and_then(Value::as_str).unwrap_or("").to_string()
        }
    };
    let text = text.trim().trim_matches('"').trim();
    if text.is_empty() {
        return Err("empty answer".into());
    }
    Ok(text.chars().take(PROFILE_REPLY_MAX).collect())
}

// ---- X-Ray storage ----------------------------------------------------------------

pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS xray (
    asin  TEXT PRIMARY KEY,
    idx   TEXT,
    edits TEXT,
    ai    TEXT
);
";

#[derive(Serialize)]
pub struct XrayStored {
    pub idx: Option<String>,
    pub edits: Option<String>,
    pub ai: Option<String>,
}

#[tauri::command]
pub fn xray_load(db: tauri::State<crate::db::Db>, asin: String) -> Result<XrayStored, String> {
    let conn = db.0.lock().unwrap();
    use rusqlite::OptionalExtension;
    let row = conn
        .query_row("SELECT idx, edits, ai FROM xray WHERE asin = ?1", [&asin], |r| {
            Ok(XrayStored { idx: r.get(0)?, edits: r.get(1)?, ai: r.get(2)? })
        })
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(row.unwrap_or(XrayStored { idx: None, edits: None, ai: None }))
}

/// Save one part ("idx", "edits" or "ai") of a book's X-Ray as JSON text.
#[tauri::command]
pub fn xray_save(db: tauri::State<crate::db::Db>, asin: String, part: String, json: String) -> Result<(), String> {
    let col = match part.as_str() {
        "idx" => "idx",
        "edits" => "edits",
        "ai" => "ai",
        _ => return Err("bad part".into()),
    };
    serde_json::from_str::<Value>(&json).map_err(|e| e.to_string())?;
    let conn = db.0.lock().unwrap();
    conn.execute(
        &format!("INSERT INTO xray (asin, {col}) VALUES (?1, ?2) ON CONFLICT(asin) DO UPDATE SET {col} = excluded.{col}"),
        rusqlite::params![asin, json],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(lang: &str) -> XrayJob {
        XrayJob {
            title: "T".into(),
            lang: lang.into(),
            people: vec![Person { id: "p1".into(), name: "Alyosha".into(), aliases: vec!["Alexey".into()], previous: None, passages: vec!["x".into()], tells: false }],
            pairs: vec![Pair {
                id: "r1".into(),
                a: "Alyosha".into(),
                b: "Ivan".into(),
                about_a: Some("Em út nhà Karamazov.".into()),
                about_b: None,
                tells_a: false,
                tells_b: true,
                previous: Some("anh – em".into()),
                passages: vec!["y".into()],
            }],
            names: vec![NameItem { id: "n1".into(), name: "Skotoprigonyevsk".into(), passages: vec!["z".into()] }],
            voices: vec![VoiceItem { id: "v1".into(), before: "Tôi mở cuốn sổ.".into(), opening: "Mấy tuần đầu ở Berlin".into(), passages: vec!["tôi học".into()] }],
            roster: vec![RosterItem { id: "p1".into(), name: "Alyosha".into() }, RosterItem { id: "p2".into(), name: "Tôi (người kể)".into() }],
        }
    }

    #[test]
    fn prompt_lists_people_and_pairs() {
        let u = user_prompt(&job("vi"));
        assert!(u.contains("[id: p1] Alyosha (also: Alexey)"));
        assert!(u.contains("[id: r1] Alyosha & Ivan"));
        assert!(u.contains("Who Alyosha: Em út nhà Karamazov.") && !u.contains("Who Ivan"), "who each is, when known");
        assert!(u.contains("Earlier label: anh – em"));
        assert!(u.contains("ALL PEOPLE") && u.contains("p2: Tôi (người kể)"));
        assert!(u.contains("NAMES") && u.contains("[id: n1] Skotoprigonyevsk"));
        assert!(u.contains("In some passages Ivan is the one who says \"tôi\".") && !u.contains("Alyosha is the one"));
        assert!(u.contains("VOICES (in book order)") && u.contains("Before: …Tôi mở cuốn sổ.") && u.contains("Opening: Mấy tuần đầu ở Berlin…"));
        let vi = system_prompt(&job("vi"));
        let en = system_prompt(&job("en"));
        assert!(vi.contains("Bố tôi") && en.contains("My father"));
        assert!(vi.contains("in Vietnamese only") && vi.contains("vợ – chồng") && !vi.contains("father"));
        assert!(en.contains("in English only") && en.contains("father – son") && !en.contains("vợ"));
        // Work ties are offered as well as family ones, so a boss is not taken for a brother-in-law.
        assert!(vi.contains("sếp – nhân viên") && vi.contains("đồng nghiệp") && en.contains("colleagues"));
        // How much each person matters, a short caption and a group, for the phone map.
        let people = &schema()["properties"]["people"]["items"];
        for f in ["role", "caption", "group"] {
            assert!(people["required"].as_array().unwrap().iter().any(|v| v == f), "{f} is required");
        }
        assert!(vi.contains("not_a_character") && vi.contains("cha của Elizabeth") && en.contains("Elizabeth's father"));
    }

    #[test]
    fn prompt_asks_only_what_the_job_has() {
        let mut j = job("vi");
        j.people.clear();
        j.pairs.clear();
        j.voices.clear();
        let s = system_prompt(&j);
        let u = user_prompt(&j);
        assert!(s.contains("NAMES lists") && !s.contains("PAIRS lists") && !s.contains("For each person"));
        assert!(!u.contains("PEOPLE\n") && !u.contains("PAIRS\n"));
        let mut j = job("vi");
        j.names.clear();
        j.people.clear();
        j.voices.clear();
        let s = system_prompt(&j);
        assert!(s.contains("PAIRS lists") && s.contains("`evidence`") && !s.contains("NAMES lists") && !s.contains("VOICES lists"));
        let mut j = job("en");
        j.names.clear();
        j.people.clear();
        j.pairs.clear();
        let s = system_prompt(&j);
        assert!(s.contains("VOICES lists") && s.contains("says \"I\"") && s.contains("\"narrator\""));
    }

    #[test]
    fn pairs_must_echo_their_names_and_quote_the_book() {
        let pairs = &schema()["properties"]["pairs"]["items"];
        for f in ["a", "b", "kind", "evidence"] {
            assert!(pairs["required"].as_array().unwrap().iter().any(|v| v == f), "{f} is required");
        }
        let kinds = pairs["properties"]["kind"]["enum"].as_array().unwrap();
        assert!(kinds.iter().any(|k| k == "work") && kinds.iter().any(|k| k == "unclear"));
        let names = &schema()["properties"]["names"]["items"]["properties"]["type"]["enum"];
        assert_eq!(names.as_array().unwrap().len(), 4);
    }

    /// Run one job from a file through the provider, with the key saved in the
    /// app: `XRAY_JOB=job.json XRAY_OUT=out.json XRAY_PROVIDER=deepseek cargo test
    /// --lib ai::tests::run_job_file -- --ignored`. For trying prompts on a real
    /// book (it spends a little of the reader's credit).
    #[test]
    #[ignore]
    fn run_job_file() {
        let path = std::env::var("XRAY_JOB").expect("XRAY_JOB");
        let out = std::env::var("XRAY_OUT").expect("XRAY_OUT");
        let provider = match std::env::var("XRAY_PROVIDER").as_deref() {
            Ok("anthropic") => Provider::Anthropic,
            _ => Provider::Deepseek,
        };
        let job: XrayJob = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let res = tauri::async_runtime::block_on(xray_ai_run(provider, job));
        let body = match res {
            Ok(r) => json!({ "result": r.result, "cost_usd": r.cost_usd, "model": r.model, "input_tokens": r.input_tokens, "output_tokens": r.output_tokens }),
            Err(e) => json!({ "error": e }),
        };
        std::fs::write(out, serde_json::to_string(&body).unwrap()).unwrap();
    }

    #[test]
    fn profile_prompt_names_the_language() {
        assert!(profile_system_prompt("vi").contains("in Vietnamese only"));
        assert!(profile_system_prompt("en").contains("in English only"));
    }

    #[test]
    fn costs_add_up() {
        assert!((cost(Provider::Anthropic, 1_000_000, 0) - 4.0).abs() < 1e-9);
        assert!((cost(Provider::Deepseek, 0, 1_000_000) - 1.2).abs() < 1e-9);
        assert_eq!(hint("sk-ant-api03-abcdefgh"), "…efgh");
    }
}
