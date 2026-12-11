use std::collections::HashSet;
use std::slice::Iter;

pub struct Target<'a> {
    pub status: &'a str,
    pub has_review: bool,
    pub has_session: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Rejection {
    pub code: &'static str,
    pub message: String,
}

#[derive(Debug, PartialEq, Eq)]
pub struct ReplaceDependencies<'a> {
    pub id: &'a str,
    pub dependencies: &'a [String],
}

fn reject(code: &'static str, message: impl Into<String>) -> Rejection {
    Rejection { code, message: message.into() }
}

fn missing() -> Rejection {
    reject("not_found", "任务不存在")
}

pub fn decide<'a>(
    id: &'a str,
    target: Option<Target<'_>>,
    proposed: Option<&'a [String]>,
    mut lookup_live: impl FnMut(&str) -> Option<&'a [String]>,
) -> Result<ReplaceDependencies<'a>, Rejection> {
    let target = target.ok_or_else(missing)?;
    if !matches!(target.status, "todo" | "paused" | "blocked") {
        return Err(reject("task_busy", "运行/待停止/待验收/终态任务不能直接改动"));
    }
    if target.has_review {
        return Err(reject("scope_changed", "已有互审，改变原任务范围须建立新任务，不能沿用旧同意"));
    }
    if target.has_session {
        return Err(reject("scope_changed", "已有执行会话，改变目标/验收/依赖/资源须新建任务，不能沿用旧上下文"));
    }
    let deps = proposed.ok_or_else(|| reject("dependency", "依赖须唯一"))?;
    let mut seen = HashSet::new();
    if !deps.iter().all(|dep| seen.insert(dep)) {
        return Err(reject("dependency", "依赖须唯一"));
    }

    let mut active = HashSet::from([id]);
    let mut stack: Vec<(&str, Iter<'_, String>)> = vec![(id, deps.iter())];
    while let Some((current, children)) = stack.last_mut() {
        if let Some(child) = children.next().map(String::as_str) {
            if !active.insert(child) {
                let chain = stack.iter().map(|(node, _)| *node).chain([child]).collect::<Vec<_>>();
                return Err(reject("cycle", format!("依赖环: {}", chain.join("→"))));
            }
            let next = lookup_live(child).ok_or_else(missing)?;
            stack.push((child, next.iter()));
        } else {
            active.remove(current);
            stack.pop();
        }
    }
    Ok(ReplaceDependencies { id, dependencies: deps })
}
