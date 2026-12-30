//! macOS Dock appearance is independent of the webview color scheme.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Choice {
    System = 0,
    Light = 1,
    Dark = 2,
}

#[cfg(any(target_os = "macos", test))]
impl Choice {
    fn saved(value: isize) -> Self {
        match value {
            1 => Self::Light,
            2 => Self::Dark,
            _ => Self::System,
        }
    }

    fn dark(self, theme: tauri::Theme) -> bool {
        self == Self::Dark || (self == Self::System && theme == tauri::Theme::Dark)
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::Choice;
    use objc2::{AllocAnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::{NSData, NSUserDefaults, ns_string};
    use tauri::{AppHandle, Manager, RunEvent, Theme, WindowEvent};

    pub fn current() -> Choice {
        Choice::saved(
            NSUserDefaults::standardUserDefaults()
                .integerForKey(ns_string!("HeldoutDockAppearance")),
        )
    }

    fn paint(choice: Choice, theme: Theme) -> Result<(), &'static str> {
        let main = MainThreadMarker::new().ok_or("Dock updates require the main thread.")?;
        let png: &[u8] = if choice.dark(theme) {
            include_bytes!("../../../brand/square/app-icon.png")
        } else {
            include_bytes!("../../../brand/square/app-icon-light.png")
        };
        let image = NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(png))
            .ok_or("Could not load the Heldout icon.")?;
        // SAFETY: The image is an owned NSImage decoded from a bundled PNG.
        // AppKit copies it on the application thread.
        unsafe { NSApplication::sharedApplication(main).setApplicationIconImage(Some(&image)) };
        Ok(())
    }

    pub fn select(choice: Choice, theme: Theme) -> Result<(), &'static str> {
        paint(choice, theme)?;
        NSUserDefaults::standardUserDefaults()
            .setInteger_forKey(choice as isize, ns_string!("HeldoutDockAppearance"));
        Ok(())
    }

    pub fn on_event(app: &AppHandle, event: RunEvent) {
        let theme = match event {
            RunEvent::Ready => app
                .get_webview_window("main")
                .and_then(|w| w.theme().ok())
                .unwrap_or(Theme::Light),
            RunEvent::WindowEvent {
                event: WindowEvent::ThemeChanged(theme),
                ..
            } if current() == Choice::System => theme,
            _ => return,
        };
        if let Err(error) = paint(current(), theme) {
            eprintln!("Heldout Dock icon: {error}");
        }
    }
}

#[cfg(target_os = "macos")]
pub use mac::on_event;

#[tauri::command]
pub async fn dock_icon(
    window: tauri::WebviewWindow,
    mode: Option<Choice>,
) -> Result<Option<Choice>, &'static str> {
    #[cfg(target_os = "macos")]
    {
        if let Some(choice) = mode {
            let theme = window
                .theme()
                .map_err(|_| "Could not check the Mac appearance.")?;
            let (tx, rx) = tokio::sync::oneshot::channel();
            window
                .run_on_main_thread(move || {
                    let _ = tx.send(mac::select(choice, theme));
                })
                .map_err(|_| "Could not change the Dock icon.")?;
            rx.await.map_err(|_| "Dock update interrupted.")??;
        }
        Ok(Some(mac::current()))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (mode, window);
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn system_follows_native_appearance_and_manual_choices_stay_fixed() {
        for theme in [tauri::Theme::Light, tauri::Theme::Dark] {
            assert_eq!(Choice::System.dark(theme), theme == tauri::Theme::Dark);
            assert!(!Choice::Light.dark(theme));
            assert!(Choice::Dark.dark(theme));
        }
        for choice in [Choice::System, Choice::Light, Choice::Dark] {
            assert_eq!(Choice::saved(choice as isize), choice);
        }
        assert_eq!(Choice::saved(42), Choice::System);
        assert!(serde_json::from_str::<Choice>("\"/tmp/icon.png\"").is_err());
    }
}
