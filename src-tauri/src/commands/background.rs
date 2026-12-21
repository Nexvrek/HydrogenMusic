// 主窗口背景的自定义图片。
//
// 用户选的图复制进 data/backgrounds/，设置里只记文件名：原图挪走删掉都不影响，卸载时勾"个性化配置"（data/ 分区）就一起删掉。不放程序安装目录：卸载校验会把安装目录里多出来的文件判成"程序文件没删掉"，而且装在 Program Files 时那里没有写权限。
//
// 每次导入都换一个新文件名（毫秒时间戳），旧图随之删掉。同名覆盖的话 WebView 会按 URL 命中缓存，换了图界面上还是旧的。
//
// 图比最大的那块显示器还大时缩到刚好铺满它，按原格式重新编码：背景层是 cover 铺法，多出来的像素窗口里显示不出来，只白占磁盘、解码内存和换图时的预载。不用缩的图原样复制，不重新编码。
use std::borrow::Cow;
use std::io::Cursor;
use std::path::{Path, PathBuf};

use image::codecs::jpeg::JpegEncoder;
use image::codecs::webp::WebPEncoder;
use image::imageops::FilterType;
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};

use crate::dbg_log;
use crate::err_log;
use crate::paths::{atomic_write_bytes, AppPaths};

const BACKGROUND_DIR: &str = "backgrounds";
/// 选图对话框的扩展名过滤器由 get_media_extensions 下发，与这里同一份
pub(crate) const IMAGE_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp"];
/// 源文件读入上限。先看文件声明的大小再读，超了不读进内存。比存下来的上限宽：大图缩到显示器大小后通常小得多
const MAX_SOURCE_BYTES: u64 = 100 * 1024 * 1024;
/// 存进应用数据的背景图上限，按缩放之后的大小比，不比原图
const MAX_BACKGROUND_BYTES: u64 = 20 * 1024 * 1024;
/// 缩完重新编码 JPEG 的质量。原图本来就是有损的，90 看不出二次压缩的损失
const JPEG_QUALITY: u8 = 90;

fn allowed_extension(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    IMAGE_EXTENSIONS.contains(&ext.as_str()).then_some(ext)
}

/// 文件名只认"纯数字.允许的扩展名"，也就是导入时自己起的名字。设置文件是用户能手改的，名字里带路径分隔符或 .. 就能指到 data/ 外面去
fn is_valid_name(name: &str) -> bool {
    let Some((stem, ext)) = name.split_once('.') else {
        return false;
    };
    !stem.is_empty()
        && stem.bytes().all(|b| b.is_ascii_digit())
        && IMAGE_EXTENSIONS.contains(&ext)
}

/// 图要缩到多大才刚好在这块显示器上铺满（cover），返回缩后的宽高；任一方向本来就不比显示器大时返回 None，缩了反而铺不满。用整数算：贴住缩得少的那一边，另一边按比例向上取整，差一个像素就会露边
fn cover_target(width: u32, height: u32, (monitor_w, monitor_h): (u32, u32)) -> Option<(u32, u32)> {
    if width <= monitor_w || height <= monitor_h {
        return None;
    }
    let (w, h) = (u64::from(width), u64::from(height));
    let (mw, mh) = (u64::from(monitor_w), u64::from(monitor_h));
    // mw/w >= mh/h 时宽方向缩得少，贴住宽
    let (tw, th) = if mw * h >= mh * w {
        (mw, (h * mw).div_ceil(w))
    } else {
        ((w * mh).div_ceil(h), mh)
    };
    // 两边都不超过原图（mw < w、mh < h），转回 u32 不会溢出
    Some((tw as u32, th as u32))
}

/// EXIF 方向转 90 度的几种，转正之后宽高互换
fn swaps_axes(orientation: Orientation) -> bool {
    matches!(
        orientation,
        Orientation::Rotate90
            | Orientation::Rotate270
            | Orientation::Rotate90FlipH
            | Orientation::Rotate270FlipH
    )
}

/// 按原格式编码缩好的图
fn encode(image: &DynamicImage, format: ImageFormat) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let result = match format {
        ImageFormat::Jpeg => {
            image.write_with_encoder(JpegEncoder::new_with_quality(&mut out, JPEG_QUALITY))
        }
        // image 只会编无损 WebP：原图是有损的话，缩完体积不一定比原图小，但分辨率下来了。换成别的格式就不是"保持原格式"了
        ImageFormat::WebP => image.write_with_encoder(WebPEncoder::new_lossless(&mut out)),
        other => image.write_to(&mut Cursor::new(&mut out), other),
    };
    result.map_err(|e| format!("缩小后的图片写出失败: {}", e))?;
    Ok(out)
}

/// 图比 monitor 大就缩到刚好铺满它、按原格式重新编码，不用缩的原样返回。格式按文件内容认，不按扩展名：改过扩展名的图浏览器照样认得出，这里也照样能缩。只读文件头就决定缩不缩，不用缩的图不解码。monitor 为 None（取不到显示器）时不缩，但文件头照样要读得出来，坏图在导入这一步就拒掉
fn fit_to_monitor<'a>(bytes: &'a [u8], monitor: Option<(u32, u32)>) -> Result<Cow<'a, [u8]>, String> {
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("图片无法解析: {}", e))?;
    let format = reader.format().ok_or("图片无法解析")?;
    let mut decoder = reader.into_decoder().map_err(|e| format!("图片无法解析: {}", e))?;
    // 手机照片常带 EXIF 方向。原样保存时浏览器显示会自己转正；重新编码会丢掉 EXIF，所以缩之前要先转正，不然缩出来的图是躺着的
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let (raw_w, raw_h) = decoder.dimensions();
    let (width, height) = if swaps_axes(orientation) { (raw_h, raw_w) } else { (raw_w, raw_h) };
    let Some((target_w, target_h)) = monitor.and_then(|m| cover_target(width, height, m)) else {
        return Ok(Cow::Borrowed(bytes));
    };
    let started = std::time::Instant::now();
    // 解码受 image 默认的内存上限（512 MB）约束：100 MB 以内也可能是压缩得极好的超大图，超了按解析失败报，不会把内存吃满
    let mut image = DynamicImage::from_decoder(decoder).map_err(|e| format!("图片无法解析: {}", e))?;
    image.apply_orientation(orientation);
    let resized = image.resize_exact(target_w, target_h, FilterType::Lanczos3);
    let encoded = encode(&resized, format)?;
    dbg_log!(
        "[background] 缩小背景图 {:?} {}x{} -> {}x{}（显示器 {:?}），{} -> {} 字节，耗时 {} ms",
        format,
        width,
        height,
        target_w,
        target_h,
        monitor,
        bytes.len(),
        encoded.len(),
        started.elapsed().as_millis()
    );
    Ok(Cow::Owned(encoded))
}

fn import_into(
    dir: &Path,
    src: &Path,
    stamp: u128,
    monitor: Option<(u32, u32)>,
) -> Result<String, String> {
    let ext = allowed_extension(src).ok_or("不支持的图片格式")?;
    let size = std::fs::metadata(src)
        .map_err(|e| format!("读取图片失败: {}", e))?
        .len();
    if size > MAX_SOURCE_BYTES {
        return Err(format!(
            "图片太大（{} MB），上限 {} MB",
            size / 1024 / 1024,
            MAX_SOURCE_BYTES / 1024 / 1024
        ));
    }
    let bytes = std::fs::read(src).map_err(|e| format!("读取图片失败: {}", e))?;
    // 读的过程中文件被换成了更大的，按实际读到的再挡一次
    if bytes.len() as u64 > MAX_SOURCE_BYTES {
        return Err("图片太大".to_string());
    }
    let output = fit_to_monitor(&bytes, monitor)?;
    if output.len() as u64 > MAX_BACKGROUND_BYTES {
        let mb = output.len() / 1024 / 1024;
        let limit = MAX_BACKGROUND_BYTES / 1024 / 1024;
        return Err(match output {
            Cow::Owned(_) => format!("图片缩到显示器大小后仍有 {} MB，上限 {} MB", mb, limit),
            Cow::Borrowed(_) => format!("图片太大（{} MB），上限 {} MB", mb, limit),
        });
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("创建背景目录失败: {}", e))?;
    let name = format!("{}.{}", stamp, ext);
    atomic_write_bytes(&dir.join(&name), &output)?;

    // 新图落盘之后再清旧图：清失败只是多占点空间，不影响这次导入
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            if entry.file_name().to_str() == Some(name.as_str()) {
                continue;
            }
            if let Err(e) = std::fs::remove_file(entry.path()) {
                dbg_log!("[background] 清理旧背景失败 {:?}: {}", entry.path(), e);
            }
        }
    }
    Ok(name)
}

fn resolve_in(dir: &Path, name: &str) -> Option<PathBuf> {
    if !is_valid_name(name) {
        return None;
    }
    let path = dir.join(name);
    path.is_file().then_some(path)
}

/// 导入这一刻所有显示器里面积最大的那块（物理像素）。窗口能拖到任何一块上全屏，按最大的那块缩就哪块都铺得满。取不到时返回 None，导入照常进行只是不缩。以后接上更大的显示器，已导入的图不会自己变清晰，得重新导入
fn largest_monitor(app: &tauri::AppHandle) -> Option<(u32, u32)> {
    let monitors = match app.available_monitors() {
        Ok(monitors) => monitors,
        Err(e) => {
            dbg_log!("[background] 取显示器失败，这次不缩: {}", e);
            return None;
        }
    };
    let largest = monitors
        .iter()
        .map(|m| (m.size().width, m.size().height))
        .filter(|&(w, h)| w > 0 && h > 0)
        .max_by_key(|&(w, h)| u64::from(w) * u64::from(h));
    if largest.is_none() {
        dbg_log!("[background] 没有可用的显示器尺寸，这次不缩");
    }
    largest
}

/// 把用户选的图片复制进 data/backgrounds/，比最大显示器大的先缩小，返回新文件名（存进设置的 backgroundImage）
#[tauri::command]
pub async fn import_background_image(
    app: tauri::AppHandle,
    paths: tauri::State<'_, AppPaths>,
    src: String,
) -> Result<String, String> {
    let dir = paths.data.join(BACKGROUND_DIR);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let monitor = largest_monitor(&app);
    // 解码与缩放是几百毫秒到几秒的 CPU 活，放到阻塞线程池上跑，不占 async 运行时的线程
    let result = tauri::async_runtime::spawn_blocking(move || {
        import_into(&dir, Path::new(&src), stamp, monitor)
    })
    .await
    .unwrap_or_else(|e| Err(format!("导入任务异常结束: {}", e)));
    match &result {
        Ok(name) => dbg_log!("[background] 导入背景图 {}", name),
        Err(e) => err_log!("[background] 导入背景图失败: {}", e),
    }
    result
}

/// 设置里的文件名 → 绝对路径。文件不在（比如卸载时只删了数据分区）或名字不合规时返回 None，前端回落默认背景。async 是为了不在主线程上碰磁盘（同步 command 跑在主线程）
#[tauri::command]
pub async fn resolve_background_image(
    paths: tauri::State<'_, AppPaths>,
    name: String,
) -> Result<Option<String>, String> {
    let resolved = resolve_in(&paths.data.join(BACKGROUND_DIR), &name);
    if resolved.is_none() {
        dbg_log!("[background] 背景图不可用: {}", name);
    }
    Ok(resolved.map(|p| p.to_string_lossy().into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hm-background-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 左半红、右半蓝的图，编成指定格式。左右分色是为了能验出缩放前有没有按 EXIF 转正
    fn split_image(width: u32, height: u32, format: ImageFormat) -> Vec<u8> {
        let img = image::RgbImage::from_fn(width, height, |x, _| {
            if x < width / 2 {
                image::Rgb([255, 0, 0])
            } else {
                image::Rgb([0, 0, 255])
            }
        });
        let mut out = Vec::new();
        DynamicImage::ImageRgb8(img)
            .write_to(&mut Cursor::new(&mut out), format)
            .unwrap();
        out
    }

    /// 在 JPEG 的 SOI 后面插一段只有方向标签的 EXIF（APP1）。image 写不出 EXIF，手拼：TIFF 小端头 + 一个 IFD 条目（0x0112 Orientation, SHORT, 值 orientation）
    fn with_exif_orientation(jpeg: &[u8], orientation: u16) -> Vec<u8> {
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II*\0");
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x0112u16.to_le_bytes());
        tiff.extend_from_slice(&3u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&orientation.to_le_bytes());
        tiff.extend_from_slice(&[0, 0]);
        tiff.extend_from_slice(&0u32.to_le_bytes());
        let mut app1 = b"Exif\0\0".to_vec();
        app1.extend_from_slice(&tiff);
        let mut out = jpeg[..2].to_vec();
        out.extend_from_slice(&[0xFF, 0xE1]);
        out.extend_from_slice(&((app1.len() + 2) as u16).to_be_bytes());
        out.extend_from_slice(&app1);
        out.extend_from_slice(&jpeg[2..]);
        out
    }

    fn decode(bytes: &[u8]) -> (ImageFormat, DynamicImage) {
        let reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().unwrap();
        let format = reader.format().unwrap();
        (format, reader.decode().unwrap())
    }

    #[test]
    fn cover_target_keeps_the_monitor_covered() {
        // 任一方向不比显示器大：不缩
        assert_eq!(cover_target(1920, 1080, (2560, 1440)), None);
        assert_eq!(cover_target(2560, 1440, (2560, 1440)), None);
        assert_eq!(cover_target(8000, 1000, (2560, 1440)), None);
        // 同比例：正好缩到显示器大小
        assert_eq!(cover_target(5120, 2880, (2560, 1440)), Some((2560, 1440)));
        // 宽图贴住高，宽按比例：8000x2000 在 2560x1440 上 → 5760x1440
        assert_eq!(cover_target(8000, 2000, (2560, 1440)), Some((5760, 1440)));
        // 竖图贴住宽，高按比例向上取整：3000x9001 → 2560x7681（7680.85 取整到 7681，差一像素就铺不满）
        assert_eq!(cover_target(3000, 9001, (2560, 1440)), Some((2560, 7681)));
    }

    #[test]
    fn oversized_image_is_scaled_down_in_its_own_format() {
        for (format, ext) in [
            (ImageFormat::Png, "png"),
            (ImageFormat::Jpeg, "jpg"),
            (ImageFormat::WebP, "webp"),
            (ImageFormat::Bmp, "bmp"),
        ] {
            let root = temp_dir(&format!("scale-{}", ext));
            let src = root.join(format!("pic.{}", ext));
            std::fs::write(&src, split_image(400, 300, format)).unwrap();
            // 显示器 200x100：宽方向缩得少（0.5 对 0.33），贴住宽 → 200x150
            let name = import_into(&root.join(BACKGROUND_DIR), &src, 1, Some((200, 100))).unwrap();
            let (out_format, out) = decode(&std::fs::read(root.join(BACKGROUND_DIR).join(&name)).unwrap());
            assert_eq!(out_format, format, "{}", ext);
            assert_eq!((out.width(), out.height()), (200, 150), "{}", ext);
            let _ = std::fs::remove_dir_all(&root);
        }
    }

    #[test]
    fn image_not_larger_than_monitor_is_kept_byte_for_byte() {
        let root = temp_dir("keep");
        let src = root.join("pic.jpg");
        let original = split_image(400, 300, ImageFormat::Jpeg);
        std::fs::write(&src, &original).unwrap();
        // 高方向不比显示器大：缩了铺不满，原样保存（不重新编码，JPEG 不会二次掉画质）
        let name = import_into(&root.join(BACKGROUND_DIR), &src, 1, Some((300, 400))).unwrap();
        assert_eq!(std::fs::read(root.join(BACKGROUND_DIR).join(&name)).unwrap(), original);
        // 取不到显示器：同样原样保存
        let name = import_into(&root.join(BACKGROUND_DIR), &src, 2, None).unwrap();
        assert_eq!(std::fs::read(root.join(BACKGROUND_DIR).join(&name)).unwrap(), original);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn exif_orientation_is_applied_before_scaling() {
        let root = temp_dir("exif");
        let src = root.join("photo.jpg");
        // 存的是 400x200 横图（左红右蓝），EXIF 方向 6 = 顺时针转 90 度显示，看到的是 200x400 竖图，原来的左边（红）转到了上面
        std::fs::write(&src, with_exif_orientation(&split_image(400, 200, ImageFormat::Jpeg), 6)).unwrap();
        let name = import_into(&root.join(BACKGROUND_DIR), &src, 1, Some((100, 100))).unwrap();
        let (_, out) = decode(&std::fs::read(root.join(BACKGROUND_DIR).join(&name)).unwrap());
        let out = out.to_rgb8();
        // 按转正后的 200x400 算：贴住宽 → 100x200
        assert_eq!(out.dimensions(), (100, 200));
        let top = out.get_pixel(50, 20);
        let bottom = out.get_pixel(50, 180);
        assert!(top[0] > 200 && top[2] < 60, "上半应为红，实际 {:?}", top);
        assert!(bottom[2] > 200 && bottom[0] < 60, "下半应为蓝，实际 {:?}", bottom);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn unreadable_image_is_rejected() {
        let root = temp_dir("broken");
        let src = root.join("pic.png");
        std::fs::write(&src, b"not an image").unwrap();
        let err = import_into(&root.join(BACKGROUND_DIR), &src, 1, Some((200, 100))).unwrap_err();
        assert!(err.contains("无法解析"), "{}", err);
        // 取不到显示器时也一样拒，坏图不进 data/
        assert!(import_into(&root.join(BACKGROUND_DIR), &src, 2, None).is_err());
        assert!(!root.join(BACKGROUND_DIR).exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn import_copies_and_replaces_previous() {
        let root = temp_dir("import");
        let dir = root.join(BACKGROUND_DIR);
        let src = root.join("pic.PNG");
        let first_bytes = split_image(40, 30, ImageFormat::Png);
        std::fs::write(&src, &first_bytes).unwrap();

        let first = import_into(&dir, &src, 100, None).unwrap();
        assert_eq!(first, "100.png");
        assert_eq!(std::fs::read(dir.join(&first)).unwrap(), first_bytes);

        // 原图删掉不影响已导入的那份
        std::fs::remove_file(&src).unwrap();
        assert!(resolve_in(&dir, &first).is_some());

        let src2 = root.join("other.jpg");
        std::fs::write(&src2, split_image(40, 30, ImageFormat::Jpeg)).unwrap();
        let second = import_into(&dir, &src2, 200, None).unwrap();
        assert_eq!(second, "200.jpg");
        // 换图后旧图清掉，目录里只剩新的
        assert!(resolve_in(&dir, &first).is_none());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn import_rejects_unsupported_extension() {
        let root = temp_dir("ext");
        let src = root.join("pic.gif");
        std::fs::write(&src, b"x").unwrap();
        assert!(import_into(&root.join(BACKGROUND_DIR), &src, 1, None).is_err());
        let no_ext = root.join("pic");
        std::fs::write(&no_ext, b"x").unwrap();
        assert!(import_into(&root.join(BACKGROUND_DIR), &no_ext, 1, None).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn import_rejects_oversized_source_before_reading() {
        let root = temp_dir("size");
        let src = root.join("big.png");
        let file = std::fs::File::create(&src).unwrap();
        // 稀疏扩到读入上限之上，不真写 100 MB
        file.set_len(MAX_SOURCE_BYTES + 1).unwrap();
        drop(file);
        let err = import_into(&root.join(BACKGROUND_DIR), &src, 1, None).unwrap_err();
        assert!(err.contains("太大"));
        assert!(!root.join(BACKGROUND_DIR).exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 在 JPEG 的 SOI 后面塞注释段（COM），把文件撑到 target 字节以上。像素不变，解码与缩放都很快，只有文件变大
    fn padded_jpeg(jpeg: &[u8], target: usize) -> Vec<u8> {
        let mut out = jpeg[..2].to_vec();
        let chunk = vec![b'x'; 65_533];
        while out.len() + jpeg.len() <= target {
            out.extend_from_slice(&[0xFF, 0xFE]);
            out.extend_from_slice(&((chunk.len() + 2) as u16).to_be_bytes());
            out.extend_from_slice(&chunk);
        }
        out.extend_from_slice(&jpeg[2..]);
        out
    }

    /// 20 MB 比的是缩放之后要存下来的那份：原图超过 20 MB、缩完在上限内的照收；不用缩的原样存，原样就超的拒
    #[test]
    fn size_limit_applies_after_scaling() {
        let root = temp_dir("size-after");
        let src = root.join("padded.jpg");
        std::fs::write(&src, padded_jpeg(&split_image(400, 300, ImageFormat::Jpeg), MAX_BACKGROUND_BYTES as usize + 1)).unwrap();
        assert!(std::fs::metadata(&src).unwrap().len() > MAX_BACKGROUND_BYTES);

        let name = import_into(&root.join(BACKGROUND_DIR), &src, 1, Some((200, 100))).unwrap();
        let stored = std::fs::read(root.join(BACKGROUND_DIR).join(&name)).unwrap();
        assert!((stored.len() as u64) < MAX_BACKGROUND_BYTES);
        let (_, out) = decode(&stored);
        assert_eq!((out.width(), out.height()), (200, 150));

        // 取不到显示器，不缩：原样就超过 20 MB，拒
        let err = import_into(&root.join(BACKGROUND_DIR), &src, 2, None).unwrap_err();
        assert!(err.contains("太大"), "{}", err);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_rejects_names_outside_the_directory() {
        let root = temp_dir("resolve");
        let dir = root.join(BACKGROUND_DIR);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(root.join("secret.png"), b"x").unwrap();
        std::fs::write(dir.join("123.png"), b"x").unwrap();

        assert!(resolve_in(&dir, "123.png").is_some());
        assert!(resolve_in(&dir, "../secret.png").is_none());
        assert!(resolve_in(&dir, "..\\secret.png").is_none());
        assert!(resolve_in(&dir, "C:\\secret.png").is_none());
        assert!(resolve_in(&dir, "123.gif").is_none());
        assert!(resolve_in(&dir, "abc.png").is_none());
        assert!(resolve_in(&dir, "999.png").is_none()); // 名字合规但文件不在
        let _ = std::fs::remove_dir_all(&root);
    }
}
