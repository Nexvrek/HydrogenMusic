//! 几路网络下载之间怎么分带宽。
//!
//! 弱网时当前这首、预排的下一首、上下几首的预载一起下，各连接平分带宽，当前这首只分到一小份，放起来一卡一卡。规则：
//! 当前这首没下完，其余下载一律让路（连接放掉，等它下完再接着下）；当前这首下完了（或者没有当前这首），其余的按优先级比例分：优先级是在预载带里的位置，下一首 1、上一首 2、下二首 3，分到的字节数按 1 : 1/2 : 1/3 的比例。
//!
//! 比例靠加权公平排队：每读一块记一笔已服务量（字节数乘优先级），谁比别人领先太多就先不读，等别人追上。
//! 不读的那条连接接收窗口会满，对面随之放慢，带宽就让给了别人。网快的时候谁都不用等，等于并行。
//! 某一路自己卡住（服务器慢、在等响应头）不算进比较，不然它会把别人一起拖住。

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// 当前在放的这首
pub(crate) const PRIORITY_CURRENT: u32 = 0;
/// 预排的无缝下一首，与预载带里的下一首同级
pub(crate) const PRIORITY_NEXT: u32 = 1;
/// 引擎没在用的（只剩已作废的解码线程拿着），排在所有人后面
pub(crate) const PRIORITY_UNCLAIMED: u32 = u32::MAX;

/// 已服务量最多可以领先别人多少（字节乘优先级）。给一点余量，不然每读一块都要轮换，连接反复停走
const SLACK: f64 = 256.0 * 1024.0;
/// 这么久没读到数据的不算在跑，比例比较时不看它
const FLOWING_WINDOW: Duration = Duration::from_millis(500);

/// 这一路现在能不能读
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Admit {
    Go,
    /// 当前这首还没下完：放掉连接，等它下完
    Yield,
    /// 比例上已经领先别人：先不读，连接留着，过一会儿再问
    Wait,
}

struct Slot {
    priority: u32,
    /// 还有东西要下（下载任务的计划不是空闲）
    active: bool,
    served: f64,
    last_read: Option<Instant>,
}

#[derive(Default)]
struct State {
    next_id: u64,
    slots: HashMap<u64, Slot>,
}

/// 一个引擎一份，所有网络来源共用
#[derive(Default)]
pub(crate) struct Arbiter {
    state: Mutex<State>,
}

impl Arbiter {
    fn lock(&self) -> MutexGuard<'_, State> {
        // 锁里只做内存读写，不会在持锁时 panic；万一中毒也照样用里面的数据
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 新开的来源一上来就要下（至少要拿响应头），登记时就算在下：当前这首登记的那一刻起别人就让路，不会被抢先发出去的请求钻空子
    pub(crate) fn register(&self, priority: u32) -> u64 {
        let mut state = self.lock();
        state.next_id += 1;
        let id = state.next_id;
        let served = min_served(&state, id, |_| true).unwrap_or(0.0);
        state.slots.insert(id, Slot { priority, active: true, served, last_read: None });
        id
    }

    pub(crate) fn unregister(&self, id: u64) {
        self.lock().slots.remove(&id);
    }

    pub(crate) fn set_priority(&self, id: u64, priority: u32) {
        if let Some(slot) = self.lock().slots.get_mut(&id) {
            slot.priority = priority;
        }
    }

    #[cfg(test)]
    pub(crate) fn priority(&self, id: u64) -> Option<u32> {
        self.lock().slots.get(&id).map(|s| s.priority)
    }

    /// 下载任务每轮报一次自己还有没有东西要下。刚开始要下的从眼下大家的进度起算，不拿之前闲着时攒下的份额去插队
    pub(crate) fn set_active(&self, id: u64, active: bool) {
        let mut state = self.lock();
        let floor = min_served(&state, id, |_| true);
        let Some(slot) = state.slots.get_mut(&id) else {
            return;
        };
        if active && !slot.active {
            if let Some(floor) = floor {
                slot.served = slot.served.max(floor);
            }
        }
        slot.active = active;
    }

    pub(crate) fn admit(&self, id: u64) -> Admit {
        let state = self.lock();
        let Some(me) = state.slots.get(&id) else {
            return Admit::Go;
        };
        if me.priority == PRIORITY_CURRENT {
            return Admit::Go;
        }
        if state.slots.values().any(|s| s.priority == PRIORITY_CURRENT && s.active) {
            return Admit::Yield;
        }
        let now = Instant::now();
        let flowing = |s: &Slot| s.last_read.is_some_and(|t| now.duration_since(t) < FLOWING_WINDOW);
        match min_served(&state, id, flowing) {
            Some(floor) if me.served > floor + SLACK => Admit::Wait,
            _ => Admit::Go,
        }
    }

    /// 读到了 bytes 字节
    pub(crate) fn consumed(&self, id: u64, bytes: usize) {
        if let Some(slot) = self.lock().slots.get_mut(&id) {
            slot.served += bytes as f64 * f64::from(slot.priority.max(1));
            slot.last_read = Some(Instant::now());
        }
    }
}

/// 除 id 之外、还在下的非当前这首里，已服务量最少的是多少
fn min_served(state: &State, id: u64, include: impl Fn(&Slot) -> bool) -> Option<f64> {
    state
        .slots
        .iter()
        .filter(|(k, s)| **k != id && s.active && s.priority != PRIORITY_CURRENT && include(s))
        .map(|(_, s)| s.served)
        .min_by(f64::total_cmp)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slot(arbiter: &Arbiter, priority: u32) -> u64 {
        arbiter.register(priority)
    }

    #[test]
    fn others_yield_while_current_is_downloading() {
        let arbiter = Arbiter::default();
        let current = slot(&arbiter, PRIORITY_CURRENT);
        let next = slot(&arbiter, PRIORITY_NEXT);
        assert_eq!(arbiter.admit(current), Admit::Go);
        assert_eq!(arbiter.admit(next), Admit::Yield);
        // 当前这首下完了（计划空闲）就放行
        arbiter.set_active(current, false);
        assert_eq!(arbiter.admit(next), Admit::Go);
    }

    /// 两路都在跑时，谁被放行谁就读一块，读出来的字节数之比是优先级的反比
    #[test]
    fn bandwidth_is_shared_in_inverse_proportion_to_priority() {
        let arbiter = Arbiter::default();
        let ids = [slot(&arbiter, 1), slot(&arbiter, 2), slot(&arbiter, 4)];
        let mut bytes = [0usize; 3];
        const CHUNK: usize = 16 * 1024;
        for _ in 0..3000 {
            // 每轮按顺序问一遍，放行的读一块（模拟各连接轮流有数据到）
            for (i, &id) in ids.iter().enumerate() {
                if arbiter.admit(id) == Admit::Go {
                    arbiter.consumed(id, CHUNK);
                    bytes[i] += CHUNK;
                }
            }
        }
        let ratio = |a: usize, b: usize| a as f64 / b as f64;
        assert!((ratio(bytes[0], bytes[1]) - 2.0).abs() < 0.1, "{bytes:?}");
        assert!((ratio(bytes[0], bytes[2]) - 4.0).abs() < 0.2, "{bytes:?}");
    }

    /// 领先的那一路要等，但领先它的对象自己卡住（半秒没读到数据）时不拖累它
    #[test]
    fn stalled_peer_does_not_hold_others_back() {
        let arbiter = Arbiter::default();
        let fast = slot(&arbiter, 1);
        let slow = slot(&arbiter, 1);
        arbiter.consumed(slow, 1);
        arbiter.consumed(fast, 1024 * 1024);
        assert_eq!(arbiter.admit(fast), Admit::Wait);
        arbiter.lock().slots.get_mut(&slow).unwrap().last_read = Some(Instant::now() - FLOWING_WINDOW * 2);
        assert_eq!(arbiter.admit(fast), Admit::Go);
    }

    /// 闲了一阵再开始下的，从眼下大家的进度起算，不靠之前攒下的份额独占带宽
    #[test]
    fn rejoining_slot_starts_from_current_progress() {
        let arbiter = Arbiter::default();
        let busy = slot(&arbiter, 1);
        let idle = slot(&arbiter, 1);
        arbiter.set_active(idle, false);
        arbiter.consumed(busy, 4 * 1024 * 1024);
        arbiter.set_active(idle, true);
        arbiter.consumed(idle, 1);
        // 刚回来的这一路已经和 busy 平起平坐：busy 不用等它把 4MB 追回来
        assert_eq!(arbiter.admit(busy), Admit::Go);
    }
}
