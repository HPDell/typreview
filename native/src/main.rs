use std::io::{self, BufRead, Write};
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};
use std::time::Instant;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde::Deserialize;
use serde_json::{Value, json};
use typst::World;
use typst::introspection::PagedPosition;
use typst::layout::{Abs, Point};
#[cfg(target_arch = "wasm32")]
use typst_as_lib::cached_file_resolver::IntoCachedFileResolver;
use typst_as_lib::conversions::IntoFileId;
use typst_as_lib::diagnostic::SourceDiagnostics;
#[cfg(target_arch = "wasm32")]
use typst_as_lib::file_resolver::FileSystemResolver;
use typst_as_lib::{TypstEngine, TypstTemplateMainFile, TypstWorld};
use typst_ide::{IdeWorld, Jump, jump_from_click};
use typst_layout::PagedDocument;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Request {
    #[serde(rename = "compile")]
    Compile {
        id: u64,
        revision: u64,
        #[serde(rename = "fileName")]
        file_name: String,
        source: String,
        #[serde(default, rename = "fontFiles")]
        font_files: Vec<String>,
    },
    #[serde(rename = "jump")]
    Jump {
        id: u64,
        revision: u64,
        page: usize,
        x: f64,
        y: f64,
    },
}

struct Session {
    engine: TypstEngine<TypstTemplateMainFile>,
    document: PagedDocument,
    file_name: PathBuf,
    root: PathBuf,
    revision: u64,
}

struct ClickWorld<'a, 'b>(&'a TypstWorld<'b>);

impl World for ClickWorld<'_, '_> {
    fn library(&self) -> &typst::utils::LazyHash<typst::Library> {
        self.0.library()
    }

    fn book(&self) -> &typst::utils::LazyHash<typst::text::FontBook> {
        self.0.book()
    }

    fn main(&self) -> typst::syntax::FileId {
        self.0.main()
    }

    fn source(&self, id: typst::syntax::FileId) -> typst::diag::FileResult<typst::syntax::Source> {
        self.0.source(id)
    }

    fn file(
        &self,
        id: typst::syntax::FileId,
    ) -> typst::diag::FileResult<typst::foundations::Bytes> {
        self.0.file(id)
    }

    fn font(&self, index: usize) -> Option<typst::text::Font> {
        self.0.font(index)
    }

    fn today(
        &self,
        offset: Option<typst::foundations::Duration>,
    ) -> Option<typst::foundations::Datetime> {
        self.0.today(offset)
    }
}

impl IdeWorld for ClickWorld<'_, '_> {
    fn upcast(&self) -> &dyn World {
        self
    }
}

fn main() {
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    let mut session: Option<Session> = None;

    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Request>(&line) {
            Ok(Request::Compile {
                id,
                revision,
                file_name,
                source,
                font_files,
            }) => compile(id, revision, &file_name, &source, &font_files, &mut session),
            Ok(Request::Jump {
                id,
                revision,
                page,
                x,
                y,
            }) => jump(id, revision, page, x, y, session.as_ref()),
            Err(error) => json!({"type": "protocolError", "message": error.to_string()}),
        };
        if writeln!(stdout, "{response}")
            .and_then(|_| stdout.flush())
            .is_err()
        {
            break;
        }
    }
}

#[cfg(target_arch = "wasm32")]
fn wasm_fonts(paths: &[String]) -> Vec<typst::text::Font> {
    static FONTS: std::sync::OnceLock<Vec<typst::text::Font>> = std::sync::OnceLock::new();
    FONTS
        .get_or_init(|| {
            let mut fonts = typst_kit::fonts::embedded()
                .map(|(font, _)| font)
                .collect::<Vec<_>>();
            for path in paths {
                if let Ok(data) = std::fs::read(path) {
                    fonts.extend(typst::text::Font::iter(typst::foundations::Bytes::new(
                        data,
                    )));
                }
            }
            fonts
        })
        .clone()
}

fn compile(
    id: u64,
    revision: u64,
    file_name: &str,
    source: &str,
    font_files: &[String],
    session: &mut Option<Session>,
) -> Value {
    let started = Instant::now();
    let path = PathBuf::from(file_name);
    let root = path.parent().unwrap_or(Path::new(".")).to_path_buf();
    #[cfg(not(target_arch = "wasm32"))]
    let builder = TypstEngine::builder()
        .main_file(("main.typ", source))
        .with_file_system_resolver(root.clone())
        .with_package_file_resolver()
        .search_fonts_with(typst_as_lib::typst_kit_options::TypstKitFontOptions::default());
    #[cfg(target_arch = "wasm32")]
    let builder = TypstEngine::builder()
        .main_file(("main.typ", source))
        .fonts(wasm_fonts(font_files));
    #[cfg(target_arch = "wasm32")]
    let builder = {
        let mut resolver = FileSystemResolver::new(root.clone());
        if let Some(package_root) = std::env::args().nth(2) {
            resolver = resolver.local_package_root(PathBuf::from(package_root));
        }
        builder.add_file_resolver(resolver.into_cached())
    };
    let engine = builder.comemo_evict_max_age(Some(10)).build();

    let result = engine.with_world(|world| {
        let warned = typst::compile::<PagedDocument>(world);
        let warnings = warned
            .warnings
            .iter()
            .map(|warning| warning.message.to_string())
            .collect::<Vec<_>>();
        match warned.output {
            Ok(document) => match typst_pdf::pdf(&document, &Default::default()) {
                Ok(pdf) => Ok((document, pdf, warnings)),
                Err(error) => Err(SourceDiagnostics::new(world, error).to_string()),
            },
            Err(errors) => Err(SourceDiagnostics::new(world, errors).to_string()),
        }
    });

    match result {
        Ok(Ok((document, pdf, warnings))) => {
            *session = Some(Session {
                engine,
                document,
                file_name: path,
                root,
                revision,
            });
            json!({
                "id": id,
                "type": "compiled",
                "pdf": BASE64.encode(pdf),
                "warnings": warnings,
                "duration": started.elapsed().as_millis(),
            })
        }
        Ok(Err(message)) => json!({"id": id, "type": "compileError", "message": message}),
        Err(error) => json!({"id": id, "type": "compileError", "message": error.to_string()}),
    }
}

fn jump(id: u64, revision: u64, page: usize, x: f64, y: f64, session: Option<&Session>) -> Value {
    let Some(session) = session else {
        return json!({"id": id, "type": "jump", "target": Value::Null});
    };
    if session.revision != revision {
        return json!({
            "id": id,
            "type": "jump",
            "target": {
                "kind": "error",
                "message": format!("预览版本不一致：点击版本 {revision}，引擎版本 {}", session.revision),
            },
        });
    }
    let Some(page) = NonZeroUsize::new(page) else {
        return json!({"id": id, "type": "jump", "target": Value::Null});
    };
    let position = PagedPosition {
        page,
        point: Point::new(Abs::pt(x), Abs::pt(y)),
    };
    let result = session.engine.with_world(|world| {
        let Some(result) = jump_from_click(&ClickWorld(world), &session.document, &position) else {
            return Ok::<Value, String>(Value::Null);
        };
        match result {
            Jump::File(file_id, offset) => {
                let source = world.source(file_id).map_err(|error| error.to_string())?;
                let path = if file_id == "main.typ".into_file_id() {
                    session.file_name.clone()
                } else {
                    file_id
                        .vpath()
                        .realize(&session.root)
                        .map_err(|error| error.to_string())?
                };
                let line = source
                    .lines()
                    .byte_to_line(offset)
                    .ok_or_else(|| "无法解析源码行号".to_string())?;
                let line_start = source
                    .lines()
                    .line_to_byte(line)
                    .ok_or_else(|| "无法解析源码行起点".to_string())?;
                let character = source.text()[line_start..offset].encode_utf16().count();
                Ok(json!({
                    "kind": "source",
                    "fileName": path.to_string_lossy(),
                    "line": line,
                    "character": character,
                }))
            }
            Jump::Position(position) => Ok(json!({
                "kind": "position",
                "page": position.page.get(),
                "x": position.point.x.to_pt(),
                "y": position.point.y.to_pt(),
            })),
            Jump::Url(url) => Ok(json!({"kind": "url", "url": url.as_str()})),
        }
    });

    let target = match result {
        Ok(Ok(target)) => target,
        Ok(Err(message)) => json!({"kind": "error", "message": message}),
        Err(error) => json!({"kind": "error", "message": error.to_string()}),
    };
    json!({"id": id, "type": "jump", "target": target})
}
