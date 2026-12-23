//! Tool handoffs: who holds which tool when, across a set of companies'
//! members. A member keeps the tool they start with until it runs out or
//! they retire; a tool left over at a retirement, and every spare, goes to
//! whoever it is worth most to among those waiting for one. Every tool fits
//! every company whose good takes a tool. Someone away wears no tool and
//! waits for none until they return.
//! The planner (`Env::handoffs`) and card pricing and retention
//! (`Roster::handoffs`) both hand tools out this way.

use crate::project::{Tool, runs_out};

/// The handoffs' margin for equal hours.
const EPS: f64 = 1e-9;

/// A tool (by its index among the caller's tools) held from hour `from`
/// until `to`.
#[derive(Clone, Copy, PartialEq)]
pub struct ToolSpan {
    pub tool: usize,
    pub from: f64,
    pub to: f64,
}

/// A company's member as the handoffs read them.
pub trait Seated {
    /// The employee, by place: ties between equal offers go to the earlier.
    fn employee(&self) -> usize;
    /// The tool they hold from hour 0.
    fn tool(&self) -> Option<usize>;
}

/// What a tool is worth to a member of a working company.
#[derive(Clone, Copy)]
pub struct Need {
    /// Whether the company's good takes a tool: if not, the member is
    /// handed none.
    pub takes_tool: bool,
    /// Hours to retirement.
    pub retire: f64,
    /// Profit per point of tool bonus: output per point of margin, times
    /// the margin.
    pub worth: f64,
    /// The bonus points their traits add to any tool.
    pub extra: f64,
    /// Whether `Timelines::contended` watches this member.
    pub watched: bool,
    /// Hours they are still away.
    pub away: f64,
}

/// The tool timelines, by group and member, and whether a watched member
/// was weighed for a free tool.
pub struct Timelines {
    pub lines: Vec<Vec<Vec<ToolSpan>>>,
    pub contended: bool,
}

/// A tool waiting to be handed out: from hour `at`, with `left` hours.
struct Spare {
    tool: usize,
    at: f64,
    left: f64,
    bonus: f64,
}

/// A member waiting for a tool.
struct Waiting {
    group: usize,
    member: usize,
    employee: usize,
    need: Need,
    /// When they need a tool from.
    from: f64,
    /// Past this hour a tool is no use to them: retirement or the end.
    until: f64,
    ran_out: bool,
}

/// A (spare, waiting) pair and what it is worth: the gain, the hour the
/// tool starts, and its hours left.
#[derive(Clone, Copy)]
struct Offer {
    gain: f64,
    start: f64,
    left: f64,
    tool: usize,
    employee: usize,
}

impl Offer {
    /// Whether this offer beats `best`: worth more, or between equal offers
    /// the earlier start, the longer tool, the earlier tool and the earlier
    /// employee (by place). Nothing beats no offer unless it is worth more
    /// than `EPS`.
    fn beats(&self, best: Option<&Offer>) -> bool {
        let Some(b) = best else {
            return self.gain > EPS + 1e-12;
        };
        self.gain > b.gain + 1e-12
            || (self.gain - b.gain).abs() <= 1e-12
                && (self.start < b.start - EPS
                    || (self.start - b.start).abs() <= EPS
                        && (self.left > b.left + EPS
                            || (self.left - b.left).abs() <= EPS
                                && (self.tool, self.employee) < (b.tool, b.employee)))
    }
}

/// The tool timelines of `groups` (each a company's members) over `end`
/// hours, with `spares` (indices into `tool`) as the pool. `need` says what
/// a tool is worth to a group's member, or None where the company isn't
/// working: its members keep what they start with and are handed nothing.
///
/// Each round hands one tool to one member: the pair worth the most, then
/// between equal offers the earlier start, the longer tool, the earlier
/// tool and the earlier employee (by place). A spare there from the start
/// goes only to someone whose own tool ran out; one left over at a
/// retirement goes to anyone waiting.
pub fn handoffs<M: Seated>(
    end: f64,
    groups: &[&[M]],
    tool: impl Fn(usize) -> Tool,
    spares: impl Iterator<Item = usize>,
    mut need: impl FnMut(usize, &M) -> Option<Need>,
) -> Timelines {
    // After a segment: wait for the next tool, or hand this one back.
    fn settle(p: &mut Waiting, line: &mut [ToolSpan], freed: &mut Vec<Spare>, end: f64) -> bool {
        let Some(seg) = line.last_mut() else {
            return false;
        };
        let retire = p.need.retire;
        if seg.to < retire - EPS {
            if seg.to < end - EPS {
                p.from = seg.to;
                p.ran_out = true;
                return true;
            }
        } else if seg.to > retire + EPS && retire < end - EPS {
            freed.push(Spare { tool: seg.tool, at: retire, left: seg.to - retire, bonus: 0.0 });
            seg.to = retire;
        }
        false
    }
    // The spares there from the start, best first for a member a tool is
    // worth something to: the higher bonus, then the longer tool, then the
    // earlier tool. Only the first can win such a member, and only the
    // last bonus can win one a tool costs.
    let mut free: Vec<Spare> = spares
        .filter_map(|t| {
            let x = tool(t);
            (x.hours > 0.0).then_some(Spare { tool: t, at: 0.0, left: x.hours, bonus: x.bonus })
        })
        .collect();
    free.sort_by(|a, b| {
        b.bonus.total_cmp(&a.bonus).then(b.left.total_cmp(&a.left)).then(a.tool.cmp(&b.tool))
    });
    // Tools left over at retirements, as they come.
    let mut freed: Vec<Spare> = Vec::new();
    let mut lines: Vec<Vec<Vec<ToolSpan>>> = groups
        .iter()
        .map(|members| {
            members
                .iter()
                .map(|m| {
                    m.tool().map_or_else(Vec::new, |t| {
                        vec![ToolSpan { tool: t, from: 0.0, to: tool(t).hours }]
                    })
                })
                .collect()
        })
        .collect();
    let mut waiting: Vec<Waiting> = Vec::new();
    for (g, members) in groups.iter().enumerate() {
        for (m, member) in members.iter().enumerate() {
            let Some(need) = need(g, member) else { continue };
            // The tool they start with wears from their return. One who
            // retires before it hands the tool on unworn.
            if let Some(first) = lines[g][m].first_mut() {
                first.to = runs_out(first.to, need.away.min(need.retire));
            }
            let mut p = Waiting {
                group: g,
                member: m,
                employee: member.employee(),
                need,
                from: need.away,
                until: need.retire.min(end) - EPS,
                ran_out: false,
            };
            let waits =
                member.tool().is_none() || settle(&mut p, &mut lines[g][m], &mut freed, end);
            if waits && need.takes_tool {
                waiting.push(p);
            }
        }
    }
    for q in &mut freed {
        q.bonus = tool(q.tool).bonus;
    }
    // Every spare there is or will be, by bonus: the spares, then the tools
    // held from the start, which are the only ones freed later.
    let (mut high, mut low) = (f64::NEG_INFINITY, f64::INFINITY);
    let held = groups.iter().flat_map(|members| members.iter().filter_map(|m| m.tool()));
    for b in free.iter().map(|q| q.bonus).chain(held.map(|t| tool(t).bonus)) {
        (high, low) = (high.max(b), low.min(b));
    }
    // The most a tool can be worth to each waiting member: an offer worth
    // less than the best so far can't win, so the line runs from the most
    // and stops at the first that falls short.
    let most: Vec<f64> = waiting
        .iter()
        .map(|p| {
            let w = p.need.worth;
            if w > 0.0 {
                w * (high + p.need.extra)
            } else if w < 0.0 {
                w * (low + p.need.extra)
            } else {
                0.0
            }
        })
        .collect();
    // The freed spares run from the highest bonus, so a member stops at the
    // first that falls short too: from the start where a tool is worth
    // something to them, from the end where it costs.
    let by_bonus = |a: &Spare, b: &Spare| b.bonus.total_cmp(&a.bonus);
    freed.sort_by(by_bonus);
    // The waiting still in line, the most a tool can be worth first.
    let mut line: Vec<usize> = (0..waiting.len()).collect();
    line.sort_by(|&a, &b| most[b].total_cmp(&most[a]));
    let watched: Vec<usize> = line.iter().copied().filter(|&pi| waiting[pi].need.watched).collect();
    let mut contended = false;
    let short = |gain: f64, best: &Option<(Offer, bool, usize, usize)>| {
        best.as_ref().is_some_and(|b| gain < b.0.gain - 1e-12)
    };
    while !(free.is_empty() && freed.is_empty()) && !line.is_empty() {
        // Whether a watched member in line is weighed for a spare.
        contended = contended
            || watched.iter().any(|&pi| {
                let p = &waiting[pi];
                p.from < p.until
                    && line.contains(&pi)
                    && (p.ran_out && !free.is_empty() || freed.iter().any(|q| q.at < p.until))
            });
        // The best offer so far, and where its spare is: (free?, index).
        let mut best: Option<(Offer, bool, usize, usize)> = None;
        for (li, &pi) in line.iter().enumerate() {
            if short(most[pi], &best) {
                break;
            }
            let p = &waiting[pi];
            if p.need.worth == 0.0 || p.from >= p.until {
                continue;
            }
            let offer = |q: &Spare| Offer {
                gain: p.need.worth * (q.bonus + p.need.extra),
                start: p.from.max(q.at),
                left: q.left,
                tool: q.tool,
                employee: p.employee,
            };
            if p.ran_out && !free.is_empty() {
                // The best spare for them: the first where a tool is worth
                // something to them, else the lowest bonus.
                let qi = if p.need.worth > 0.0 {
                    0
                } else {
                    let low = free[free.len() - 1].bonus;
                    free.iter().position(|q| q.bonus == low).unwrap_or(free.len() - 1)
                };
                let o = offer(&free[qi]);
                if o.beats(best.as_ref().map(|b| &b.0)) {
                    best = Some((o, true, qi, li));
                }
            }
            let n = freed.len();
            for k in 0..n {
                let qi = if p.need.worth > 0.0 { k } else { n - 1 - k };
                let o = offer(&freed[qi]);
                if short(o.gain, &best) {
                    break;
                }
                if o.start < p.until && o.beats(best.as_ref().map(|b| &b.0)) {
                    best = Some((o, false, qi, li));
                }
            }
        }
        let Some((o, from_free, qi, li)) = best else { break };
        let q = if from_free { free.remove(qi) } else { freed.remove(qi) };
        let pi = line[li];
        let (g, m) = (waiting[pi].group, waiting[pi].member);
        lines[g][m].push(ToolSpan { tool: q.tool, from: o.start, to: o.start + q.left });
        let freed_before = freed.len();
        if !settle(&mut waiting[pi], &mut lines[g][m], &mut freed, end) {
            line.remove(li);
        }
        if freed.len() > freed_before {
            let mut q = freed.remove(freed_before);
            q.bonus = tool(q.tool).bonus;
            let at = freed.partition_point(|x| by_bonus(x, &q).is_le());
            freed.insert(at, q);
        }
    }
    Timelines { lines, contended }
}
