#[derive(Debug, PartialEq, Eq)]
pub struct Rejection {
    pub code: &'static str,
    pub message: &'static str,
}

#[derive(Debug, PartialEq, Eq)]
pub enum WriteIntent {
    Keep,
    SetStatus(&'static str),
    MarkDeleted,
}

pub fn decide(
    status: Option<&str>,
    action: Option<&str>,
    has_live_dependent: impl FnOnce() -> bool,
) -> Result<WriteIntent, Rejection> {
    use WriteIntent::{Keep, MarkDeleted, SetStatus};
    let reject = |code, message| Err(Rejection { code, message });
    let Some(status) = status else {
        return reject("not_found", "任务不存在");
    };
    match action {
        Some("delete") => {
            if matches!(status, "running" | "pause_requested" | "cancel_requested") {
                return reject("task_busy", "运行项先取消并确认停止，删除卡片不会停止执行");
            }
            if has_live_dependent() {
                return reject("dependency", "仍被其他任务依赖");
            }
            Ok(MarkDeleted)
        }
        Some("resume" | "rework") => match status {
            "paused" | "blocked" | "review" => Ok(SetStatus("todo")),
            _ => reject("control", "当前状态不可恢复/返工"),
        },
        Some("pause") => match status {
            "running" => Ok(SetStatus("pause_requested")),
            "pause_requested" => Ok(Keep),
            "cancel_requested" => reject("control", "取消受理后不能降为暂停"),
            "done" | "cancelled" => reject("control", "终态任务不能用暂停/取消重新打开"),
            _ => Ok(SetStatus("paused")),
        },
        Some("cancel") => match status {
            "running" | "pause_requested" | "cancel_requested" => Ok(SetStatus("cancel_requested")),
            "done" | "cancelled" => reject("control", "终态任务不能用暂停/取消重新打开"),
            _ => Ok(SetStatus("cancelled")),
        },
        _ => reject("control", "未知任务动作"),
    }
}
