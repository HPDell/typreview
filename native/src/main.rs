use std::borrow::Cow;
use std::io::{self, BufRead, Write};
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::Deserialize;
use serde_json::{Value, json};
use typst::World;
use typst::diag::{FileError, FileResult};
use typst::foundations::Bytes;
use typst::introspection::PagedPosition;
use typst::layout::{Abs, Point};
use typst::syntax::{FileId, RootedPath, Source, VirtualPath, VirtualRoot};
#[cfg(target_arch = "wasm32")]
use typst_as_lib::cached_file_resolver::IntoCachedFileResolver;
use typst_as_lib::diagnostic::SourceDiagnostics;
use typst_as_lib::file_resolver::FileResolver;
use typst_as_lib::file_resolver::FileSystemResolver;
use typst_as_lib::{TypstEngine, TypstTemplateCollection, TypstWorld};
use typst_ide::{IdeWorld, Jump, jump_from_click};
use typst_kit::files::{FileLoader, FileStore};
#[cfg(target_arch = "wasm32")]
use typst_kit::fonts::{FontPath, FontStore};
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
        #[serde(rename = "cacheMaxAge")]
        cache_max_age: usize,
    },
    #[serde(rename = "jump")]
    Jump {
        id: u64,
        revision: u64,
        page: usize,
        x: f64,
        y: f64,
        #[serde(default)]
        language: String,
    },
}

#[derive(Clone)]
struct MainSourceResolver {
    source: Arc<Mutex<Source>>,
}

impl FileResolver for MainSourceResolver {
    fn resolve_binary(&self, _id: FileId) -> FileResult<Cow<'_, Bytes>> {
        Err(FileError::NotFound(PathBuf::new()))
    }

    fn resolve_source(&self, id: FileId) -> FileResult<Cow<'_, Source>> {
        let source = self
            .source
            .lock()
            .map_err(|_| FileError::Other(Some("Main source lock is poisoned".into())))?;
        if id == source.id() {
            return Ok(Cow::Owned(source.clone()));
        }
        Err(FileError::NotFound(PathBuf::new()))
    }
}

struct Session {
    engine: TypstEngine<TypstTemplateCollection>,
    document: Option<PagedDocument>,
    main_source: Arc<Mutex<Source>>,
    main: FileId,
    project: FileStore<ProjectFiles>,
    #[cfg(target_arch = "wasm32")]
    fonts: &'static FontStore,
    file_name: PathBuf,
    root: PathBuf,
    revision: u64,
    cache_max_age: usize,
}

impl Session {
    fn preview_world<'a, 'b>(&'a self, inner: &'a TypstWorld<'b>) -> PreviewWorld<'a, 'b> {
        PreviewWorld {
            inner,
            project: &self.project,
            #[cfg(target_arch = "wasm32")]
            fonts: self.fonts,
        }
    }
}

struct ProjectFiles(FileSystemResolver);

impl FileLoader for ProjectFiles {
    fn load(&self, id: FileId) -> FileResult<Bytes> {
        self.0.resolve_binary(id).map(Cow::into_owned)
    }
}

struct PreviewWorld<'a, 'b> {
    inner: &'a TypstWorld<'b>,
    project: &'a FileStore<ProjectFiles>,
    #[cfg(target_arch = "wasm32")]
    fonts: &'a FontStore,
}

impl World for PreviewWorld<'_, '_> {
    fn library(&self) -> &typst::utils::LazyHash<typst::Library> {
        self.inner.library()
    }

    fn book(&self) -> &typst::utils::LazyHash<typst::text::FontBook> {
        #[cfg(target_arch = "wasm32")]
        return self.fonts.book();
        #[cfg(not(target_arch = "wasm32"))]
        self.inner.book()
    }

    fn main(&self) -> typst::syntax::FileId {
        self.inner.main()
    }

    fn source(&self, id: typst::syntax::FileId) -> typst::diag::FileResult<typst::syntax::Source> {
        if id == self.main() || matches!(id.root(), VirtualRoot::Package(_)) {
            self.inner.source(id)
        } else {
            self.project.source(id)
        }
    }

    fn file(
        &self,
        id: typst::syntax::FileId,
    ) -> typst::diag::FileResult<typst::foundations::Bytes> {
        if matches!(id.root(), VirtualRoot::Package(_)) {
            self.inner.file(id)
        } else {
            self.project.file(id)
        }
    }

    fn font(&self, index: usize) -> Option<typst::text::Font> {
        #[cfg(target_arch = "wasm32")]
        return self.fonts.font(index);
        #[cfg(not(target_arch = "wasm32"))]
        self.inner.font(index)
    }

    fn today(
        &self,
        offset: Option<typst::foundations::Duration>,
    ) -> Option<typst::foundations::Datetime> {
        self.inner.today(offset)
    }
}

impl IdeWorld for PreviewWorld<'_, '_> {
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
        let (mut response, pdf) = match serde_json::from_str::<Request>(&line) {
            Ok(Request::Compile {
                id,
                revision,
                file_name,
                source,
                font_files,
                cache_max_age,
            }) => compile(
                id,
                revision,
                &file_name,
                &source,
                &font_files,
                cache_max_age,
                &mut session,
            ),
            Ok(Request::Jump {
                id,
                revision,
                page,
                x,
                y,
                language,
            }) => (
                jump(id, revision, page, x, y, &language, session.as_ref()),
                None,
            ),
            Err(error) => (
                json!({"type": "protocolError", "message": error.to_string()}),
                None,
            ),
        };
        let write_result = if let Some(pdf) = pdf {
            response["pdfLength"] = json!(pdf.len());
            writeln!(stdout, "{response}")
                .and_then(|_| stdout.write_all(&pdf))
                .and_then(|_| stdout.flush())
        } else {
            writeln!(stdout, "{response}").and_then(|_| stdout.flush())
        };
        if write_result.is_err() {
            break;
        }
    }
}

#[cfg(target_arch = "wasm32")]
fn wasm_fonts(paths: &[String]) -> &'static FontStore {
    static FONTS: std::sync::OnceLock<FontStore> = std::sync::OnceLock::new();
    FONTS.get_or_init(|| {
        let mut fonts = FontStore::new();
        fonts.extend(typst_kit::fonts::embedded());
        for path in paths {
            let Ok(data) = std::fs::read(path) else {
                continue;
            };
            let count = ttf_parser::fonts_in_collection(&data).unwrap_or(1);
            for index in 0..count {
                if let Some(info) = typst::text::FontInfo::new(&data, index) {
                    fonts.push((
                        FontPath {
                            path: PathBuf::from(path),
                            index,
                        },
                        info,
                    ));
                }
            }
        }
        fonts
    })
}

fn create_session(
    file_name: &Path,
    main: FileId,
    root: PathBuf,
    source: &str,
    _font_files: &[String],
    cache_max_age: usize,
) -> Session {
    let main_source = Arc::new(Mutex::new(Source::new(main, source.to_owned())));
    let main_resolver = MainSourceResolver {
        source: main_source.clone(),
    };
    #[cfg(not(target_arch = "wasm32"))]
    let builder = TypstEngine::builder()
        .add_file_resolver(main_resolver)
        .with_package_file_resolver()
        .search_fonts_with(typst_as_lib::typst_kit_options::TypstKitFontOptions::default());
    #[cfg(target_arch = "wasm32")]
    let builder = TypstEngine::builder().add_file_resolver(main_resolver);
    #[cfg(target_arch = "wasm32")]
    let builder = {
        let resolver =
            FileSystemResolver::new(root.clone()).local_package_root(PathBuf::from("/packages"));
        let cache_resolver = FileSystemResolver::new(root.clone())
            .local_package_root(PathBuf::from("/package-cache"));
        builder
            .add_file_resolver(resolver.into_cached())
            .add_file_resolver(cache_resolver.into_cached())
    };
    Session {
        engine: builder.comemo_evict_max_age(Some(cache_max_age)).build(),
        document: None,
        main_source,
        main,
        project: FileStore::new(ProjectFiles(FileSystemResolver::new(root.clone()))),
        #[cfg(target_arch = "wasm32")]
        fonts: wasm_fonts(_font_files),
        file_name: file_name.to_path_buf(),
        root,
        revision: 0,
        cache_max_age,
    }
}

fn compile(
    id: u64,
    revision: u64,
    file_name: &str,
    source: &str,
    font_files: &[String],
    cache_max_age: usize,
    session: &mut Option<Session>,
) -> (Value, Option<Vec<u8>>) {
    let started = Instant::now();
    let path = PathBuf::from(file_name);
    #[cfg(target_arch = "wasm32")]
    let root = Path::new("/project");
    #[cfg(not(target_arch = "wasm32"))]
    let root = path.parent().unwrap_or(Path::new(""));
    let rebuild = match session.as_ref() {
        Some(session) => session.file_name != path || session.cache_max_age != cache_max_age,
        None => true,
    };
    let engine_started = Instant::now();
    if rebuild {
        let main = match VirtualPath::virtualize(root, &path) {
            Ok(path) => RootedPath::new(VirtualRoot::Project, path).intern(),
            Err(error) => {
                return (
                    json!({"id": id, "type": "compileError", "message": error.to_string()}),
                    None,
                );
            }
        };
        *session = Some(create_session(
            &path,
            main,
            root.to_path_buf(),
            source,
            font_files,
            cache_max_age,
        ));
    }
    let engine_duration = if rebuild {
        engine_started.elapsed().as_millis()
    } else {
        0
    };
    let session = session.as_mut().expect("session was initialized");

    let source_started = Instant::now();
    match session.main_source.lock() {
        Ok(mut main_source) => {
            main_source.replace(source);
        }
        Err(_) => {
            return (
                json!({"id": id, "type": "compileError", "message": "Main source lock is poisoned"}),
                None,
            );
        }
    }
    let source_duration = source_started.elapsed().as_millis();

    // Typst may request the same image or source during multiple layout passes.
    // Start a new snapshot for each compilation so on-disk changes are visible.
    session.project.reset();
    let result = session.engine.with_world(session.main, |inner| {
        let world = session.preview_world(inner);
        let compile_started = Instant::now();
        let warned = typst::compile::<PagedDocument>(&world);
        let compile_duration = compile_started.elapsed().as_millis();
        let warnings = warned
            .warnings
            .iter()
            .map(|warning| warning.message.to_string())
            .collect::<Vec<_>>();
        match warned.output {
            Ok(document) => {
                let pdf_started = Instant::now();
                match typst_pdf::pdf(&document, &Default::default()) {
                    Ok(pdf) => Ok((
                        document,
                        pdf,
                        warnings,
                        compile_duration,
                        pdf_started.elapsed().as_millis(),
                    )),
                    Err(error) => Err(SourceDiagnostics::new(&world, error).to_string()),
                }
            }
            Err(errors) => Err(SourceDiagnostics::new(&world, errors).to_string()),
        }
    });

    match result {
        Ok(Ok((document, pdf, warnings, compile_duration, pdf_duration))) => {
            session.document = Some(document);
            session.revision = revision;
            let response = json!({
                "id": id,
                "type": "compiled",
                "warnings": warnings,
                "duration": started.elapsed().as_millis(),
                "timings": {
                    "engine": engine_duration,
                    "source": source_duration,
                    "compile": compile_duration,
                    "pdf": pdf_duration,
                },
            });
            (response, Some(pdf))
        }
        Ok(Err(message)) => (
            json!({"id": id, "type": "compileError", "message": message}),
            None,
        ),
        Err(error) => (
            json!({"id": id, "type": "compileError", "message": error.to_string()}),
            None,
        ),
    }
}

fn jump(
    id: u64,
    revision: u64,
    page: usize,
    x: f64,
    y: f64,
    language: &str,
    session: Option<&Session>,
) -> Value {
    let Some(session) = session else {
        return json!({"id": id, "type": "jump", "target": Value::Null});
    };
    if session.revision != revision {
        let message = if language.to_lowercase().starts_with("zh") {
            format!(
                "预览版本不一致：点击版本 {revision}，引擎版本 {}",
                session.revision
            )
        } else {
            format!(
                "Preview version mismatch: clicked revision {revision}, engine revision {}",
                session.revision
            )
        };
        return json!({
            "id": id,
            "type": "jump",
            "target": {
                "kind": "error",
                "message": message,
            },
        });
    }
    let Some(page) = NonZeroUsize::new(page) else {
        return json!({"id": id, "type": "jump", "target": Value::Null});
    };
    let Some(document) = session.document.as_ref() else {
        return json!({"id": id, "type": "jump", "target": Value::Null});
    };
    let position = PagedPosition {
        page,
        point: Point::new(Abs::pt(x), Abs::pt(y)),
    };
    let result = session
        .engine
        .world_builder(session.main)
        .build()
        .map(|inner| {
            let world = session.preview_world(&inner);
            let Some(result) = jump_from_click(&world, document, &position) else {
                return Ok::<Value, String>(Value::Null);
            };
            match result {
                Jump::File(file_id, offset) => {
                    let source = world.source(file_id).map_err(|error| error.to_string())?;
                    let path = if file_id == session.main {
                        session.file_name.clone()
                    } else {
                        file_id
                            .vpath()
                            .realize(&session.root)
                            .map_err(|error| error.to_string())?
                    };
                    let line = source.lines().byte_to_line(offset).ok_or_else(|| {
                        if language.to_lowercase().starts_with("zh") {
                            "无法解析源码行号".to_string()
                        } else {
                            "Unable to resolve the source line number".to_string()
                        }
                    })?;
                    let line_start = source.lines().line_to_byte(line).ok_or_else(|| {
                        if language.to_lowercase().starts_with("zh") {
                            "无法解析源码行起点".to_string()
                        } else {
                            "Unable to resolve the source line start".to_string()
                        }
                    })?;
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
