#[cfg(target_os = "macos")]
use std::sync::Mutex;
#[cfg(target_os = "macos")]
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, SubmenuBuilder};
#[cfg(target_os = "macos")]
use tauri::{Emitter, Manager, Runtime};
use tauri::AppHandle;

#[cfg(target_os = "macos")]
pub struct MacRecentMenuState(Mutex<Vec<String>>);

#[cfg(target_os = "macos")]
impl MacRecentMenuState {
    pub fn new(initial: Vec<String>) -> Self {
        Self(Mutex::new(initial))
    }

    pub fn replace(&self, next: Vec<String>) {
        if let Ok(mut guard) = self.0.lock() {
            *guard = next;
        }
    }

    pub fn get(&self, idx: usize) -> Option<String> {
        self.0.lock().ok().and_then(|g| g.get(idx).cloned())
    }
}

#[cfg(target_os = "macos")]
pub fn build_macos_menu<R: Runtime>(
    app: &AppHandle<R>,
    recent_files: &[String],
) -> tauri::Result<Menu<R>> {
    // 1. 文件 (File)
    let file_new = MenuItem::with_id(app, "file.new", "新建标签页", true, Some("CmdOrCtrl+N"))?;
    let file_open = MenuItem::with_id(app, "file.open", "打开…", true, Some("CmdOrCtrl+O"))?;
    let file_open_folder =
        MenuItem::with_id(app, "file.open_folder", "打开文件夹…", true, Some("CmdOrCtrl+Shift+O"))?;

    let mut recent_builder = SubmenuBuilder::new(app, "最近打开");
    if recent_files.is_empty() {
        let empty_item = MenuItem::with_id(
            app,
            "file.recent.empty",
            "暂无最近打开的文件",
            false,
            None::<&str>,
        )?;
        recent_builder = recent_builder.item(&empty_item);
    } else {
        for (idx, raw_path) in recent_files.iter().take(10).enumerate() {
            let label = std::path::Path::new(raw_path)
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(raw_path);
            let item = MenuItem::with_id(
                app,
                format!("file.recent.{idx}"),
                label,
                true,
                None::<&str>,
            )?;
            recent_builder = recent_builder.item(&item);
        }
    }
    let clear_recent = MenuItem::with_id(
        app,
        "file.clear_recent",
        "清空最近打开",
        !recent_files.is_empty(),
        None::<&str>,
    )?;
    let recent_menu = recent_builder.separator().item(&clear_recent).build()?;

    let file_close_tab =
        MenuItem::with_id(app, "file.close_tab", "关闭当前标签页", true, Some("CmdOrCtrl+W"))?;
    let file_save = MenuItem::with_id(app, "file.save", "保存", true, Some("CmdOrCtrl+S"))?;
    let file_save_as =
        MenuItem::with_id(app, "file.save_as", "另存为…", true, Some("CmdOrCtrl+Shift+S"))?;
    let file_autosave =
        MenuItem::with_id(app, "file.toggle_autosave", "自动保存（开 / 关）", true, None::<&str>)?;
    let file_export_pdf =
        MenuItem::with_id(app, "file.export_pdf", "导出 / 打印 PDF…", true, Some("CmdOrCtrl+P"))?;
    let file_export_html =
        MenuItem::with_id(app, "file.export_html", "导出单文件 HTML…", true, None::<&str>)?;

    let file_menu = SubmenuBuilder::new(app, "文件")
        .item(&file_new)
        .item(&file_open)
        .item(&file_open_folder)
        .item(&recent_menu)
        .item(&file_close_tab)
        .separator()
        .item(&file_save)
        .item(&file_save_as)
        .item(&file_autosave)
        .separator()
        .item(&file_export_pdf)
        .item(&file_export_html)
        .build()?;

    // 2. 编辑 (Edit)
    let edit_undo = MenuItem::with_id(app, "edit.undo", "撤销", true, Some("CmdOrCtrl+Z"))?;
    let edit_redo = MenuItem::with_id(app, "edit.redo", "重做", true, Some("CmdOrCtrl+Shift+Z"))?;
    let edit_copy_html = MenuItem::with_id(
        app,
        "edit.copy_html",
        "复制为富文本 HTML",
        true,
        Some("CmdOrCtrl+Shift+C"),
    )?;
    let edit_find = MenuItem::with_id(app, "edit.find", "查找…", true, Some("CmdOrCtrl+F"))?;
    let edit_replace =
        MenuItem::with_id(app, "edit.replace", "替换…", true, Some("CmdOrCtrl+Alt+F"))?;
    let edit_global_search = MenuItem::with_id(
        app,
        "edit.global_search",
        "在文件夹中查找…",
        true,
        Some("CmdOrCtrl+Shift+F"),
    )?;
    let edit_menu = SubmenuBuilder::new(app, "编辑")
        .item(&edit_undo)
        .item(&edit_redo)
        .separator()
        .item(&PredefinedMenuItem::cut(app, Some("剪切"))?)
        .item(&PredefinedMenuItem::copy(app, Some("复制"))?)
        .item(&PredefinedMenuItem::paste(app, Some("粘贴"))?)
        .item(&edit_copy_html)
        .item(&PredefinedMenuItem::select_all(app, Some("全选"))?)
        .separator()
        .item(&edit_find)
        .item(&edit_replace)
        .item(&edit_global_search)
        .build()?;

    // 3. 段落 (Paragraph)
    let para_h1 = MenuItem::with_id(app, "para.h1", "一级标题", true, Some("CmdOrCtrl+1"))?;
    let para_h2 = MenuItem::with_id(app, "para.h2", "二级标题", true, Some("CmdOrCtrl+2"))?;
    let para_h3 = MenuItem::with_id(app, "para.h3", "三级标题", true, Some("CmdOrCtrl+3"))?;
    let para_h4 = MenuItem::with_id(app, "para.h4", "四级标题", true, Some("CmdOrCtrl+4"))?;
    let para_h5 = MenuItem::with_id(app, "para.h5", "五级标题", true, Some("CmdOrCtrl+5"))?;
    let para_h6 = MenuItem::with_id(app, "para.h6", "六级标题", true, Some("CmdOrCtrl+6"))?;
    let para_normal =
        MenuItem::with_id(app, "para.paragraph", "普通段落", true, Some("CmdOrCtrl+0"))?;
    let para_table = MenuItem::with_id(app, "para.table", "插入表格", true, Some("CmdOrCtrl+T"))?;
    let para_code =
        MenuItem::with_id(app, "para.codeblock", "围栏代码块", true, Some("CmdOrCtrl+Shift+K"))?;
    let para_math =
        MenuItem::with_id(app, "para.mathblock", "公式块", true, Some("CmdOrCtrl+Shift+M"))?;
    let para_quote =
        MenuItem::with_id(app, "para.quote", "引用块", true, Some("CmdOrCtrl+Alt+Q"))?;
    let para_ul =
        MenuItem::with_id(app, "para.ul", "无序列表", true, Some("CmdOrCtrl+Shift+]"))?;
    let para_ol =
        MenuItem::with_id(app, "para.ol", "有序列表", true, Some("CmdOrCtrl+Shift+["))?;
    let para_task =
        MenuItem::with_id(app, "para.task", "任务列表", true, Some("CmdOrCtrl+Shift+X"))?;
    let para_hr =
        MenuItem::with_id(app, "para.hr", "水平分割线", true, None::<&str>)?;

    let para_menu = SubmenuBuilder::new(app, "段落")
        .item(&para_h1)
        .item(&para_h2)
        .item(&para_h3)
        .item(&para_h4)
        .item(&para_h5)
        .item(&para_h6)
        .item(&para_normal)
        .separator()
        .item(&para_table)
        .item(&para_code)
        .item(&para_math)
        .item(&para_quote)
        .separator()
        .item(&para_ul)
        .item(&para_ol)
        .item(&para_task)
        .separator()
        .item(&para_hr)
        .build()?;

    // 4. 格式 (Format)
    let fmt_bold = MenuItem::with_id(app, "fmt.bold", "加粗", true, Some("CmdOrCtrl+B"))?;
    let fmt_italic = MenuItem::with_id(app, "fmt.italic", "斜体", true, Some("CmdOrCtrl+I"))?;
    let fmt_strike =
        MenuItem::with_id(app, "fmt.strike", "删除线", true, Some("Alt+Shift+5"))?;
    let fmt_code = MenuItem::with_id(app, "fmt.code", "行内代码", true, Some("Ctrl+`"))?;
    let fmt_link = MenuItem::with_id(app, "fmt.link", "超链接…", true, Some("CmdOrCtrl+K"))?;
    let fmt_image =
        MenuItem::with_id(app, "fmt.image", "插入本地图片…", true, Some("CmdOrCtrl+Shift+I"))?;
    let fmt_clear =
        MenuItem::with_id(app, "fmt.clear", "清除样式", true, Some("CmdOrCtrl+\\"))?;

    let fmt_menu = SubmenuBuilder::new(app, "格式")
        .item(&fmt_bold)
        .item(&fmt_italic)
        .item(&fmt_strike)
        .item(&fmt_code)
        .separator()
        .item(&fmt_link)
        .item(&fmt_image)
        .separator()
        .item(&fmt_clear)
        .build()?;

    // 5. 视图与主题 (View & Themes)
    let view_outline =
        MenuItem::with_id(app, "view.show_outline", "大纲", true, Some("CmdOrCtrl+Shift+1"))?;
    let view_files = MenuItem::with_id(
        app,
        "view.toggle_folder_panel",
        "右侧文件夹面板",
        true,
        Some("CmdOrCtrl+Shift+2"),
    )?;
    let view_toggle_sidebar = MenuItem::with_id(
        app,
        "view.toggle_sidebar",
        "左侧大纲栏",
        true,
        Some("CmdOrCtrl+Shift+L"),
    )?;
    let view_toggle_source = MenuItem::with_id(
        app,
        "view.toggle_source",
        "源代码模式",
        true,
        Some("CmdOrCtrl+/"),
    )?;
    let view_focus_mode =
        MenuItem::with_id(app, "view.toggle_focus", "专注模式", true, Some("F8"))?;
    let view_typewriter_mode =
        MenuItem::with_id(app, "view.toggle_typewriter", "打字机模式", true, Some("F9"))?;
    let view_zoom_in =
        MenuItem::with_id(app, "view.zoom_in", "放大字号", true, Some("CmdOrCtrl+="))?;
    let view_zoom_out =
        MenuItem::with_id(app, "view.zoom_out", "缩小字号", true, Some("CmdOrCtrl+-"))?;
    let view_zoom_reset =
        MenuItem::with_id(app, "view.zoom_reset", "重置字号 (100%)", true, None::<&str>)?;

    let theme_github = MenuItem::with_id(app, "theme.github", "主题：GitHub", true, None::<&str>)?;
    let theme_newsprint =
        MenuItem::with_id(app, "theme.newsprint", "主题：Newsprint 报纸", true, None::<&str>)?;
    let theme_vue = MenuItem::with_id(app, "theme.vue", "主题：Vue 清新绿", true, None::<&str>)?;
    let theme_lapis = MenuItem::with_id(app, "theme.lapis", "主题：Lapis 靛蓝", true, None::<&str>)?;
    let theme_night =
        MenuItem::with_id(app, "theme.night", "主题：Night 暗夜", true, None::<&str>)?;
    let theme_nord = MenuItem::with_id(app, "theme.nord", "主题：Nord 极光", true, None::<&str>)?;
    let theme_folder =
        MenuItem::with_id(app, "theme.open_folder", "自定义主题目录路径…", true, None::<&str>)?;
    let help_shortcuts =
        MenuItem::with_id(app, "help.shortcuts", "快捷键一览…", true, Some("F1"))?;

    let view_menu = SubmenuBuilder::new(app, "视图与主题")
        .item(&view_outline)
        .item(&view_files)
        .item(&view_toggle_sidebar)
        .separator()
        .item(&view_toggle_source)
        .item(&view_focus_mode)
        .item(&view_typewriter_mode)
        .separator()
        .item(&view_zoom_in)
        .item(&view_zoom_out)
        .item(&view_zoom_reset)
        .separator()
        .item(&theme_github)
        .item(&theme_newsprint)
        .item(&theme_vue)
        .item(&theme_lapis)
        .item(&theme_night)
        .item(&theme_nord)
        .separator()
        .item(&theme_folder)
        .item(&help_shortcuts)
        .build()?;

    let app_check_update =
        MenuItem::with_id(app, "help.check_update", "检查更新…", true, None::<&str>)?;
    let app_license = MenuItem::with_id(
        app,
        "help.license",
        "输入激活码 / 授权信息…",
        true,
        None::<&str>,
    )?;
    let app_menu_quit =
        MenuItem::with_id(app, "app.quit", "退出 Typeveil", true, Some("CmdOrCtrl+Q"))?;
    let app_menu = SubmenuBuilder::new(app, "Typeveil")
        .item(&PredefinedMenuItem::about(app, Some("关于 Typeveil"), None)?)
        .item(&app_check_update)
        .separator()
        .item(&app_license)
        .separator()
        .item(&PredefinedMenuItem::hide(app, Some("隐藏 Typeveil"))?)
        .item(&PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?)
        .item(&PredefinedMenuItem::show_all(app, Some("全部显示"))?)
        .separator()
        .item(&app_menu_quit)
        .build()?;
    let window_menu = SubmenuBuilder::new(app, "窗口")
        .item(&PredefinedMenuItem::minimize(app, Some("最小化"))?)
        .item(&PredefinedMenuItem::maximize(app, Some("缩放"))?)
        .separator()
        .item(&PredefinedMenuItem::fullscreen(app, Some("切换全屏"))?)
        .build()?;

    Menu::with_items(
        app,
        &[
            &app_menu,
            &file_menu,
            &edit_menu,
            &para_menu,
            &fmt_menu,
            &view_menu,
            &window_menu,
        ],
    )
}

#[cfg(target_os = "macos")]
pub fn sync_macos_recent_menu(app: &AppHandle, recent_files: &[String]) {
    if let Some(state) = app.try_state::<MacRecentMenuState>() {
        state.replace(recent_files.to_vec());
    }
    let app_clone = app.clone();
    let list = recent_files.to_vec();
    let _ = app.run_on_main_thread(move || {
        if let Ok(menu) = build_macos_menu(&app_clone, &list) {
            let _ = app_clone.set_menu(menu);
        }
    });
}

#[cfg(not(target_os = "macos"))]
pub fn sync_macos_recent_menu(_app: &AppHandle, _recent_files: &[String]) {}

#[cfg(target_os = "macos")]
pub fn bind_menu_events<R: Runtime>(app: &AppHandle<R>) {
    app.on_menu_event(|app_handle, event| {
        let id = event.id().as_ref();
        if id == "app.quit" {
            crate::window_setup::request_graceful_app_quit(app_handle);
            return;
        }
        if let Some(idx_str) = id.strip_prefix("file.recent.") {
            if let Ok(idx) = idx_str.parse::<usize>() {
                let target = app_handle
                    .try_state::<MacRecentMenuState>()
                    .and_then(|st| st.get(idx));
                if let Some(path) = target {
                    if let Some(win) = app_handle.get_webview_window("main") {
                        if !win.is_visible().unwrap_or(true) {
                            crate::window_setup::reveal_main_window(&win);
                        }
                        let _ = win.emit("app://open-recent-path", path);
                    }
                }
            }
            return;
        }
        if let Some(win) = app_handle.get_webview_window("main") {
            if !win.is_visible().unwrap_or(true) {
                if id == "file.close_tab" {
                    return;
                }
                crate::window_setup::reveal_main_window(&win);
                if id == "file.new" {
                    let _ = win.emit("app://menu-action", "file.new_from_reopen".to_string());
                    return;
                }
            }
            let _ = win.emit("app://menu-action", id.to_string());
        }
    });
}
