//! Card pricing (`EmployeePlanner.cardSession`, the planner worker's
//! `priceSubject` path) and retention (`retentionSession`).
//!
//! A session decodes its snapshot once (`Roster`). Card pricing then works
//! per subject and tool assignment (a `State`): a menu of local plans (moves,
//! swaps, tool choices), each plan's companies laid out once with their tool
//! timelines (`handoffs`) and the subject left as a gap, and a card's
//! variants of the subject (records made from the subject's
//! `EmployeeRecord`, changed by the card's outcomes in the module) projected
//! into that gap with `project::CallProjector`, no JS round trip per variant.
//! Prices the pool asks for (Reroll's outlook; the later hands a Second
//! Wind adds, Cram takes away or Double down deals; and the later pool's
//! path cards, against which a Luck card or a trait's later hands are
//! valued: priced where the subject stays, `Menu`, `Pricer::later_card`)
//! come from `quote` itself (`rules::Price::Given`, failing with its
//! `Fail`; `rules::Stays`).
//!
//! What is kept, and under what key: the session's most recently used
//! projections, by the company's layout and the subject's variant (the
//! fields of the record a card can change, `Pricer::variant_key`); per
//! price, the subject's company in each plan by variant; per (subject,
//! tools) state, its plans and layouts, its `Ranking` (best plan, every
//! plan's value, short menu) by the price's base variant (the subject with
//! the price's numbers, `Pricer::base_variant`), and its quotes and trait
//! shifts by the rules' inputs (`PriceOptions`, which fix the base variant)
//! and card, both compared by value. Employees, companies and tools go in
//! snapshot order, and ties break on it.
//!
//! What the facade (js/employee-planner.js) does around a session: the
//! exclusions and input checks before it (`withExclusions`, `validate`), the
//! price's options merged into `e` and `ctx`, plan descriptions and notes
//! (text), and the retention's warnings and unpriced list.

use crate::cache::Recent;
use crate::cards::Stat;
use crate::cfg::CFG;
use crate::check;
use crate::handoffs::{self, Need, Seated, ToolSpan};
use crate::hash::FastMap;
use crate::model::{Card, Code, Context, Kind, RulesEmployee, ToolStretch};
use crate::planner;
use crate::project::{
    CallProjector, CompanyRecord, EmployeeRecord, HeldMember, IndexRange, Member, Projected,
    Segment, Tool, TraitRecord, Who, day_count, intern, working_days,
};
use crate::rules::{self, ALL_POLARITIES, Memo, Outcome, OutcomeTrait, Price};
use crate::snapshot::{Snapshot, Truthy};
use crate::sort::sort_places;
use crate::traits::{Polarity, Trait, TraitSet};
use serde::ser::SerializeMap;
use serde::{Deserialize, Serialize, Serializer};
use std::borrow::Cow;
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// Thresholds are evaluated exactly at event boundaries (the planner's EPS).
const EPS: f64 = 1e-9;
/// Plans tested per subject (`CARD_PLAN_CAP`).
pub const PLAN_CAP: usize = 256;
/// Projections kept (`cache::Recent`): about 15 MB at most, and every
/// distinct projection of the capture rosters' card sessions (about 95,000
/// priced, fewer distinct).
const PROJECTIONS_KEPT: usize = 80_000;
/// The short menu: the best plans overall, and the best at each place.
const SCREEN_TOP: usize = 16;
const SCREEN_PER_PLACE: usize = 3;
/// A word no index or interned id takes: the subject's gap in a layout, the
/// end of a list.
const NONE: u64 = u64::MAX;

/// `TOOL_TYPES`: the tool types. Every tool works in every company, so
/// there is one, the hammer, and every good a company makes takes it.
pub const TOOL_TYPES: [&str; 1] = ["hammer"];

/// `TOOL_CODES`: the names tool item codes start with (`sickle3` is a tier 3
/// tool), each with its tool type. The game kept the codes of the tool types
/// it had before every tool became a hammer.
pub const TOOL_CODES: [(&str, &str); 6] = [
    ("sickle", "hammer"),
    ("pickaxe", "hammer"),
    ("skillet", "hammer"),
    ("hammer", "hammer"),
    ("flask", "hammer"),
    ("caliper", "hammer"),
];

/// The tool type a good takes: the hammer, whatever the good; None for no
/// good.
pub fn tool_type_of(product: &str) -> Option<&'static str> {
    (!product.is_empty()).then_some(TOOL_TYPES[0])
}

/// The type of a tool from its item code (`sickle3`) or a code's name
/// (`sickle`); None for anything that isn't a tool.
pub fn tool_type_of_code(code: &str) -> Option<&'static str> {
    let name = code.trim_end_matches(|c: char| c.is_ascii_digit());
    TOOL_CODES.iter().find(|(n, _)| *n == name).map(|(_, ty)| *ty)
}

/// Why a price failed; `message` is its text (a card price's `failure`,
/// the error a retention price throws).
#[derive(Clone, Copy)]
pub enum Fail {
    Budget,
    /// The employee isn't in a planned company.
    NotPlanned,
    /// A number the projection reads is missing (`check::numbers_known`).
    UnknownNumbers,
}
impl Fail {
    pub fn message(self) -> &'static str {
        match self {
            Fail::Budget => "Projection budget reached.",
            Fail::NotPlanned => "The employee isn't in a planned company.",
            Fail::UnknownNumbers => check::UNKNOWN_NUMBERS,
        }
    }
}

// --- The snapshot, as card pricing and retention read it ---

#[derive(Clone, Copy, PartialEq)]
enum Holder {
    Free,
    Employee(usize),
    Missing,
}

struct RosterTool {
    tool: Tool,
    holder: Holder,
}

/// A session's snapshot as card pricing and retention read it: each
/// employee and company as the projection reads them and what the planner
/// looks up besides.
pub struct Roster {
    /// Whether every number the projection reads is known where the
    /// session plans (`check::numbers_known`): a price fails if not.
    numbers_known: bool,
    /// `s.days * 24`, the tool timelines' end; `s.hours`, if set, the
    /// projections' (`s.hours ?? s.days * 24`).
    timeline_end: f64,
    projection_hours: Option<f64>,
    training_quota: f64,
    management: f64,
    toolbox_value: f64,
    people: Vec<EmployeeRecord>,
    companies: Vec<CompanyRecord>,
    capacity: Vec<f64>,
    tools: Vec<RosterTool>,
    /// Each employee's equipped tool, by its place in `tools`.
    equipped: Vec<Option<usize>>,
    /// Each employee's company (index), if it is in the snapshot.
    company_of: Vec<Option<usize>>,
    locked: Vec<bool>,
    /// `e.specializations[company.product] || 0`, by employee then company.
    specializations: Vec<f64>,
    /// Traits that change no projection of this snapshot: Recruiter without
    /// a company whose hiring is valued, Trainer without trainings beyond
    /// one a day.
    idle_traits: TraitSet,
    /// How many employees each company has now.
    current_size: Vec<f64>,
    /// Per employee: hours to retirement, output per point of margin, the
    /// trait points a tool adds.
    retirement: Vec<f64>,
    output_per_margin: Vec<f64>,
    tool_trait_bonus: Vec<f64>,
    /// The companies being planned.
    planned: Vec<usize>,
}

/// An employee and the tool they start with.
#[derive(Clone, Copy)]
struct MemberTool {
    employee: usize,
    tool: Option<usize>,
}
impl Seated for MemberTool {
    fn employee(&self) -> usize {
        self.employee
    }
    fn tool(&self) -> Option<usize> {
        self.tool
    }
}

/// A company and its members, for `handoffs`.
struct CompanyGroup {
    company: usize,
    members: Vec<MemberTool>,
}

/// The subject's place in a company's members, and the variant's record
/// projected there.
#[derive(Clone, Copy)]
struct Gap<'a> {
    member: usize,
    record: &'a EmployeeRecord,
}

/// A projection workspace and the company its call holds (copied in only
/// when it changes).
#[derive(Default)]
struct CompanyProjector {
    calls: CallProjector,
    company: Option<usize>,
}

impl Roster {
    /// The session's snapshot (with its exclusions and horizon).
    pub fn new(s: &Snapshot) -> Roster {
        let company_count = s.companies.len();
        let mut idle_traits = TraitSet::EMPTY;
        if !s.companies.iter().any(|c| c.record.scouting.is_some()) {
            idle_traits = idle_traits.with(Trait::Recruiter);
        }
        if s.training_quota <= 1.0 {
            idle_traits = idle_traits.with(Trait::Trainer);
        }
        let mut roster = Roster {
            numbers_known: check::numbers_known(&planner::Env::new(planner::Plan::new(s))),
            timeline_end: s.days * 24.0,
            projection_hours: s.hours,
            training_quota: s.training_quota,
            management: s.management,
            toolbox_value: s.toolbox_value,
            people: Vec::with_capacity(s.employees.len()),
            companies: s.companies.iter().map(|c| c.record.clone()).collect(),
            capacity: s.companies.iter().map(|c| c.capacity).collect(),
            tools: s
                .tools
                .iter()
                .map(|t| RosterTool {
                    tool: t.tool,
                    holder: if t.holder == 0 {
                        Holder::Free
                    } else {
                        s.last_employee(t.holder).map_or(Holder::Missing, Holder::Employee)
                    },
                })
                .collect(),
            equipped: Vec::new(),
            company_of: Vec::new(),
            locked: Vec::new(),
            specializations: Vec::new(),
            idle_traits,
            current_size: vec![0.0; company_count],
            retirement: Vec::new(),
            output_per_margin: Vec::new(),
            tool_trait_bonus: Vec::new(),
            planned: Vec::new(),
        };
        for e in &s.employees {
            let record = &e.record;
            roster.company_of.push(s.first_company(record.company));
            roster.locked.push(e.locked);
            roster.equipped.push(s.last_tool(e.equipped));
            for c in &s.companies {
                // `e.specializations[c.product] || 0`.
                let good =
                    if c.record.product == 0 { intern("undefined") } else { c.record.product };
                roster.specializations.push(e.saved_days(good).unwrap_or(0.0));
            }
            roster.retirement.push(working_days(record) * 24.0);
            roster.output_per_margin.push((record.production + record.trait_production) / 4.0);
            roster.tool_trait_bonus.push(record.traits.iter().fold(0.0, |v, t| {
                v + match t.id {
                    Some(Trait::Handy) => 40.0,
                    Some(Trait::Improviser) => -25.0,
                    _ => 0.0,
                }
            }));
            roster.people.push(record.clone());
        }
        for company in roster.company_of.iter().flatten() {
            roster.current_size[*company] += 1.0;
        }
        roster.planned = (0..company_count).filter(|&i| !s.companies[i].excluded).collect();
        roster
    }

    pub fn len(&self) -> usize {
        self.people.len()
    }

    fn compatible(&self, tool: usize, company: usize) -> bool {
        self.companies[company].tool_type == self.tools[tool].tool.tool_type
    }

    fn specialization(&self, employee: usize, company: usize) -> f64 {
        self.specializations[employee * self.companies.len() + company]
    }

    /// The tool timelines of `groups`, by group and member, with `spares` as
    /// the pool (`handoffs::handoffs`).
    fn handoffs(
        &self,
        end: f64,
        groups: &[CompanyGroup],
        spares: impl Iterator<Item = usize>,
    ) -> Vec<Vec<Vec<ToolSpan>>> {
        let members: Vec<&[MemberTool]> = groups.iter().map(|g| &g.members[..]).collect();
        let need = |g: usize, m: &MemberTool| {
            let c = &self.companies[groups[g].company];
            (!c.disabled).then(|| Need {
                takes_tool: c.tool_type != 0,
                retire: self.retirement[m.employee],
                worth: self.output_per_margin[m.employee] * c.margin,
                extra: self.tool_trait_bonus[m.employee],
                watched: false,
                away: self.people[m.employee].away_hours,
            })
        };
        handoffs::handoffs(end, &members, |t| self.tools[t].tool, spares, need).lines
    }

    /// Each employee's tools over the timeline with every tool where it is
    /// now, as a price's stay hands them out across the planned companies:
    /// `[from, to, bonus]`; None outside the planned companies.
    pub fn tool_lines(&self) -> Vec<Option<Vec<ToolStretch>>> {
        let groups: Vec<CompanyGroup> = self
            .planned
            .iter()
            .map(|&company| CompanyGroup {
                company,
                members: (0..self.len())
                    .filter(|&x| self.company_of[x] == Some(company))
                    .map(|x| MemberTool { employee: x, tool: self.equipped[x] })
                    .collect(),
            })
            .collect();
        let held: HashSet<usize> =
            groups.iter().flat_map(|g| g.members.iter().filter_map(|m| m.tool)).collect();
        let spares = (0..self.tools.len()).filter(|t| {
            !held.contains(t)
                && match self.tools[*t].holder {
                    Holder::Free => true,
                    Holder::Employee(i) => {
                        self.company_of[i].is_some_and(|c| self.planned.contains(&c))
                    }
                    Holder::Missing => false,
                }
        });
        let lines = self.handoffs(self.timeline_end, &groups, spares);
        let mut out = vec![None; self.len()];
        for (group, lines) in groups.iter().zip(lines) {
            for (member, line) in group.members.iter().zip(lines) {
                out[member.employee] = Some(
                    line.iter()
                        .map(|x| ToolStretch(x.from, x.to, self.tools[x.tool].tool.bonus))
                        .collect(),
                );
            }
        }
        out
    }

    /// Builds the projection's call for one company and projects it: members
    /// in order, each the snapshot's employee or (at the `gap`, and at
    /// `peer`: a coworker a Study buddy gave a point) a held record, with its
    /// tool from hour 0 and its timeline. `seats_held`: seats counted as
    /// taken that no member fills (`Call::seats_held`).
    #[allow(clippy::too_many_arguments)]
    fn project<'p>(
        &self,
        projector: &'p mut CompanyProjector,
        end: f64,
        company: usize,
        members: &[LayoutMember],
        gap: Option<Gap>,
        peer: Option<Gap>,
        seats_held: f64,
    ) -> &'p Projected {
        if projector.company != Some(company) {
            projector.calls.call.company = self.companies[company].clone();
            projector.company = Some(company);
        }
        let call = &mut projector.calls.call;
        call.end = end;
        call.training_quota = self.training_quota;
        call.management = self.management;
        call.toolbox_value = self.toolbox_value;
        call.current_size = self.current_size[company];
        call.seats_held = seats_held;
        call.members.clear();
        call.segments.clear();
        for (k, member) in members.iter().enumerate() {
            let start = call.segments.len();
            for x in &member.line {
                let t = &self.tools[x.tool].tool;
                call.segments.push(Segment {
                    tool_type: t.tool_type,
                    bonus: t.bonus,
                    from: x.from,
                    to: x.to,
                });
            }
            call.members.push(Member {
                who: if gap.is_some_and(|gap| gap.member == k) {
                    Who::Held(0)
                } else if peer.is_some_and(|peer| peer.member == k) {
                    Who::Held(usize::from(gap.is_some()))
                } else {
                    Who::Snapshot(member.employee)
                },
                saved: self.specialization(member.employee, company),
                tool: member.tool.map(|t| self.tools[t].tool),
                line: Some(IndexRange { start, count: member.line.len() }),
            });
        }
        fn held<'g>(x: Gap<'g>) -> HeldMember<'g> {
            HeldMember { employee: x.record, saved: 0.0, tool: None, line: None, line_start: 0.0 }
        }
        let (both, one);
        let held: &[HeldMember] = match (gap, peer) {
            (Some(a), Some(b)) => {
                both = [held(a), held(b)];
                &both
            }
            (Some(a), None) | (None, Some(a)) => {
                one = [held(a)];
                &one
            }
            (None, None) => &[],
        };
        projector.calls.run(&self.people, held)
    }
}

/// A company's member in a layout: employee, tool from hour 0, timeline.
struct LayoutMember {
    employee: usize,
    tool: Option<usize>,
    line: Vec<ToolSpan>,
}

/// A projection: its value, and its rows at hour 0 (members working then,
/// in member order) with each one's totals.
pub struct Projection {
    pub value: f64,
    rows: Vec<ProjectionRow>,
    /// The value by day.
    daily: Vec<f64>,
    /// The value made on each day: `daily` less the training values in it
    /// (each training's value over the days after it, on its day).
    worked: Vec<f64>,
}
#[derive(Clone, Copy)]
struct ProjectionRow {
    id: u32,
    employee: usize,
    /// The subject's gap, where the variant was projected.
    subject: bool,
    value: f64,
    training: f64,
    min_happiness: f64,
}

/// A member as `projection_of` reads its output.
struct ProjectedMember {
    id: u32,
    employee: usize,
    subject: bool,
    working_days: f64,
}

fn projection_of(
    projected: &Projected,
    members: impl Iterator<Item = ProjectedMember>,
) -> Projection {
    let rows = members
        .zip(&projected.members)
        .filter(|(m, _)| 0.0 < m.working_days * 24.0)
        .map(|(m, totals)| ProjectionRow {
            id: m.id,
            employee: m.employee,
            subject: m.subject,
            value: totals.value,
            training: totals.training,
            min_happiness: totals.min_happiness,
        })
        .collect();
    let mut worked = projected.daily.clone();
    for &(_, day, v) in &projected.credits {
        worked[day] -= v;
    }
    Projection { value: projected.value, rows, daily: projected.daily.clone(), worked }
}

fn has_trait(e: &EmployeeRecord, t: Trait) -> bool {
    e.traits.iter().any(|x| x.id == Some(t))
}

// --- Card pricing ---

/// What a local plan changes: nothing, tools, a move or a swap.
#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum PlanKind {
    Stay,
    Tool,
    Move,
    Swap,
}

/// An employee moving to a company (places in the snapshot).
#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize)]
struct Move {
    employee: usize,
    company: usize,
}

/// A local plan: its moves and every planned employee's tool (by `people`
/// position; a tool's place in the snapshot), as `{ kind, changes:
/// [{ employee, company }], equipment: [tool | null] }`.
#[derive(Serialize)]
pub struct Plan {
    kind: PlanKind,
    changes: Vec<Move>,
    equipment: Vec<Option<usize>>,
}

/// What tells plans apart: their moves and tools.
#[derive(PartialEq, Eq, Hash)]
struct PlanKey {
    changes: Vec<Move>,
    equipment: Vec<Option<usize>>,
}

struct LayoutGroup {
    company: usize,
    members: Vec<LayoutMember>,
    /// The subject's place among the members, in its company.
    gap: Option<usize>,
    key: u32,
}
/// A plan's companies, and once worked out, the projections of those
/// without the subject (`fixed`).
struct Layout {
    groups: Vec<LayoutGroup>,
    touched: Vec<usize>,
    fixed: OnceCell<Rc<FixedGroups>>,
}
/// A layout's projections without the subject: by group, None for the
/// subject's (`subject_group`), and the value of those before and after it.
struct FixedGroups {
    projections: Vec<Option<Rc<Projection>>>,
    subject_group: usize,
    value_before: f64,
    values_after: Vec<f64>,
}

/// A projected plan for one variant: the value, its layout with the fixed
/// projections, and the subject's company's projection.
#[derive(Clone)]
struct PlanProjection {
    value: f64,
    layout: Rc<Layout>,
    fixed: Rc<FixedGroups>,
    subject: Rc<Projection>,
    /// A Study buddy's coworker's company where it isn't the subject's: its
    /// group and its projection with their point.
    peer: Option<(usize, Rc<Projection>)>,
}

impl PlanProjection {
    /// The plan's value by day, its companies' summed.
    fn daily(&self) -> Vec<f64> {
        let mut days = self.subject.daily.clone();
        for i in 0..self.fixed.projections.len() {
            if i == self.fixed.subject_group {
                continue;
            }
            for (d, v) in days.iter_mut().zip(&self.group(i).daily) {
                *d += v;
            }
        }
        days
    }
    /// The value the subject's company makes on each day
    /// (`Projection::worked`). Two variants on one plan differ only there,
    /// and in a Study buddy's coworker's company: the others are the plan's.
    fn worked(&self) -> Cow<'_, [f64]> {
        let Some((at, peer)) = &self.peer else { return Cow::Borrowed(&self.subject.worked) };
        let fixed = self.fixed.projections[*at].as_deref();
        let mut worked = self.subject.worked.clone();
        for (day, w) in worked.iter_mut().enumerate() {
            *w += peer.worked.get(day).copied().unwrap_or(0.0)
                - fixed.and_then(|f| f.worked.get(day)).copied().unwrap_or(0.0);
        }
        Cow::Owned(worked)
    }
    /// Group `i`'s projection.
    fn group(&self, i: usize) -> &Projection {
        match &self.peer {
            Some((at, peer)) if *at == i => peer,
            _ => self.fixed.projections[i].as_deref().unwrap_or(&self.subject),
        }
    }
    /// Every row, by company.
    fn rows(&self) -> impl Iterator<Item = &ProjectionRow> {
        (0..self.fixed.projections.len()).flat_map(|i| self.group(i).rows.iter())
    }
}

struct Best {
    value: f64,
    plan: usize,
    projection: PlanProjection,
}

/// A state's plans ranked for one base variant: the best plan, each plan's
/// value in `plans` order (the stay plan's is the stay value), and the
/// short menu for forecasts, made when a price first asks for it
/// (`Pricer::screened`).
struct Ranking {
    best: Best,
    scores: Vec<f64>,
    screened: OnceCell<Vec<usize>>,
}

/// How a quote priced its card.
#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum QuoteKind {
    /// From the card's outcomes, each on its best plan.
    Outcomes,
    /// A fresh hand.
    Reroll,
    SecondWind,
    /// Trait and stat apart, in a forecast.
    WildCard,
    /// Not priced (`unpriced` names the trait if one is why).
    Unpriced,
}

/// The plans an outcome quote compared.
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Coverage {
    FullMenu,
    ShortMenu,
    RestrictedPair,
}

/// The plans a quote looks at for the subject.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Menu {
    /// Every plan: a card dealt now.
    Full,
    /// The short menu (`screened`): a pool card in the feed or in Reroll's
    /// outlook.
    Short,
    /// None but where the subject is: a card of the later hands a Second
    /// Wind adds, which the careers take where the subject stays. Only its
    /// `stay` is worked out, and its value is that.
    Stay,
    /// As `Stay`, for the employee a Cram leaves: a card of the hand that
    /// Cram takes away (`lost_card`), its later hands and path those of one
    /// training fewer (none where the Cram leaves none).
    Lost,
}

/// What an outcome quote leaves out, for the facade's note.
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum QuoteNote {
    /// Anchor's protection against quitting.
    Anchor,
    /// The planner's assumptions (Trainer, Recruiter, Lucky Charm, Jinx).
    Assumptions,
    /// A Wild Card's non-output effects.
    WildCard,
}

/// What `quote` worked out: `{ kind, value, stay, outcomes, plan,
/// coverage, note, unpriced }`. On a priced quote `unpriced` is the trait
/// of "Two new habits" the value leaves out.
#[derive(Clone)]
pub struct Quote {
    pub kind: QuoteKind,
    pub value: Option<f64>,
    pub stay: Option<f64>,
    pub outcomes: Vec<OutcomeQuote>,
    pub plan: usize,
    pub coverage: Coverage,
    pub note: Option<QuoteNote>,
    pub unpriced: Option<Code>,
    /// The stay's value made on each day (`PlanProjection::worked`), what
    /// the card does to later hands left out: `Pricer::counted_from` counts it
    /// from a later day. None where the quote isn't worked out by day.
    pub daily: Option<Rc<[f64]>>,
    /// The part of the stay a bad trait the card gives adds through the
    /// later hands, its Rehab dealt in them (`rules::dealt_traits`): a card
    /// dealt late in the career (`Pricer::later_card`) has none after it.
    pub rehab: f64,
    /// What the quote's plan costs the team when the subject takes
    /// nothing, in PP: the baseline's best plan less that plan, without the
    /// card, as the value counts them (0 on the stay plan; by chance over
    /// the outcomes). The value is the card on its plan against no card
    /// there, less this. NaN on a Wild card's short menu, which takes no
    /// plan per outcome.
    pub cost: f64,
}

impl Serialize for Quote {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut m = s.serialize_map(Some(8))?;
        m.serialize_entry("kind", &self.kind)?;
        m.serialize_entry("value", &self.value)?;
        m.serialize_entry("stay", &self.stay)?;
        m.serialize_entry("outcomes", &self.outcomes)?;
        m.serialize_entry("plan", &self.plan)?;
        m.serialize_entry("coverage", &self.coverage)?;
        m.serialize_entry("note", &self.note)?;
        m.serialize_entry("unpriced", &self.unpriced.as_ref().map(Code::as_str))?;
        m.serialize_entry("cost", &self.cost)?;
        m.end()
    }
}

/// One outcome of a card, priced on its best plan: `{ p, arg, value, stay,
/// plan, cost }`.
#[derive(Clone, Serialize)]
pub struct OutcomeQuote {
    #[serde(rename = "p")]
    pub probability: f64,
    pub arg: Option<Rc<str>>,
    pub value: f64,
    pub stay: f64,
    pub plan: usize,
    /// What the outcome's plan costs the team (`Quote::cost`).
    pub cost: f64,
}

/// `traitShift`: gaining a trait, on its best plan and staying, and the
/// stay made by day (`PlanProjection::worked`).
#[derive(Clone)]
struct Shift {
    value: f64,
    stay: f64,
}

/// One subject under one tool assignment: its plans and everything priced on them.
struct State {
    subject: usize,
    plans: Vec<Plan>,
    total: f64,
    /// By the base variant's key (`Pricer::variant_key`), made on the first
    /// price with it.
    rankings: RefCell<HashMap<u32, Rc<Ranking>>>,
    /// By (options, card, menu), numbered by the session. The options fix
    /// the base variant, so the ranking a quote is measured from.
    quotes: RefCell<HashMap<(u32, u32, Menu), Rc<Quote>>>,
    /// By (options, trait): a Wild Card's trait alone (`Pricer::trait_shift`).
    shifts: RefCell<HashMap<(u32, u8), Shift>>,
    /// By options: the later pool's path cards at their quotes where the
    /// subject stays (`Pricer::stays`).
    stays: RefCell<HashMap<u32, Rc<rules::Stays>>>,
    /// By options: a Double down in a later hand dealt with a training
    /// after it (`Pricer::later_double_down`).
    later_double_downs: RefCell<HashMap<u32, f64>>,
    /// By a price's number with trainings added to its path
    /// (`Pricer::with_added`): that path, and the one once a Cram has
    /// taken a training of it.
    added_paths: RefCell<HashMap<u32, AddedPaths>>,
    layouts: RefCell<Vec<Option<Rc<Layout>>>>,
    /// The subject's tools in the stay plan (`CardSession::with_stay_tools`),
    /// None outside the planned companies.
    stay_tools: OnceCell<Option<Rc<[ToolStretch]>>>,
}

/// A path with trainings added to it, and its Cram's (`Pricer::with_added`).
type AddedPaths = (Option<Rc<PricePath>>, Option<Rc<PricePath>>);

/// The bit of a price's number that says its path holds trainings added to
/// it (`Pricer::with_added`), so its quotes are kept apart from those of
/// its options alone.
const ADDED: u32 = 1 << 31;

/// The session's projection cache, keys and workspace.
struct Caches {
    /// By (company's layout, subject variant): `LayoutGroup::key`,
    /// `Variant::key` (`u32::MAX` without the subject).
    projections: Recent<(u32, u32), Rc<Projection>>,
    /// A company's members and their tool timelines, numbered.
    group_keys: HashMap<Vec<u64>, u32>,
    /// The subject's variants, by what tells their projections apart (`variant_key`).
    variant_keys: HashMap<Vec<u64>, u32>,
    /// The cards priced, numbered by their place here.
    cards: Vec<Card>,
    /// The numbers of `cards` by `Card::bucket`, in order.
    card_buckets: FastMap<u64, Vec<u32>>,
    /// The rules' inputs priced with (`PriceOptions`), numbered likewise,
    /// each with the rules' memos for its employee and forecast employee
    /// (pure in those and the context, so kept across prices).
    options: Vec<(Rc<PriceOptions>, Rc<Memo>, Rc<Memo>)>,
    /// The prices with trainings added to their path, by their options'
    /// number and the trainings added (`Pricer::with_added`).
    added_keys: HashMap<Vec<u64>, u32>,
    projector: CompanyProjector,
}
/// The number of a list of words: the next free one if it is new.
fn key_number(map: &mut HashMap<Vec<u64>, u32>, words: Vec<u64>) -> u32 {
    let n = map.len() as u32;
    *map.entry(words).or_insert(n)
}
/// What a price's rules read besides the cards: `e`, the forecasts' `e`
/// and the context. Quotes and trait shifts are kept per value of these.
#[derive(PartialEq)]
struct PriceOptions {
    employee: RulesEmployee,
    forecast_employee: RulesEmployee,
    context: Context,
}

pub struct CardSession {
    roster: Roster,
    projection_end: f64,
    /// Employees of the planned companies; plans' equipment follows it.
    people: Vec<usize>,
    /// Each employee's place in `people`.
    positions: Vec<Option<usize>>,
    allow_moves: bool,
    /// Traits whose display row says unpriced (the facade's list).
    unpriced: TraitSet,
    /// Whether hiring is valued in a planned company.
    planned_recruitment: bool,
    /// By (subject, each employee's tool): the state's number.
    state_numbers: HashMap<(usize, Vec<Option<usize>>), u32>,
    states: Vec<Rc<State>>,
    caches: RefCell<Caches>,
}

/// Per call: the inputs the facade merged, as the rules and the projection read them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Inputs {
    subject: usize,
    /// Each employee's tool (its place in the snapshot's tools), or null.
    tools: Vec<Option<usize>>,
    /// Projections the price may run; unknown is 80,000.
    budget: Option<f64>,
    /// Whether the cards are priced on the short menu (`Menu::Short`).
    #[serde(default)]
    feed: Truthy,
    /// `e`, the subject over the options (decoded with the defaults), for
    /// the rules, and the forecasts' `e` (the options' Luck).
    employee: RulesEmployee,
    forecast_employee: RulesEmployee,
    /// The rules' context; its PP value (1 when unknown) converts the
    /// projections' money into PP.
    context: Context,
    cards: Vec<Card>,
}

/// A price's result: `{ state, quotes, baseline, tested, total,
/// projections, warnings }`, plans by index in the state
/// (`CardSession::plan`).
#[derive(Serialize)]
pub struct Priced {
    /// The (subject, tools) state's number, for its plans.
    pub state: u32,
    pub quotes: Vec<Rc<Quote>>,
    pub baseline: usize,
    pub tested: usize,
    pub total: f64,
    pub projections: f64,
    /// Employees already below 30 happiness in the best plan.
    pub warnings: Vec<usize>,
}

/// A price, or why it couldn't be made: `{ failure }` with the message.
#[derive(Serialize)]
#[serde(untagged)]
pub enum PriceResult {
    Priced(Priced),
    Failed { failure: &'static str },
}

impl From<Result<Priced, Fail>> for PriceResult {
    fn from(result: Result<Priced, Fail>) -> PriceResult {
        match result {
            Ok(priced) => PriceResult::Priced(priced),
            Err(f) => PriceResult::Failed { failure: f.message() },
        }
    }
}

impl CardSession {
    /// Card variants change Luck against a reference: an employee without a
    /// training base Luck takes today's (`e.luck ?? 0`), so their own Luck
    /// reaches only toolbox loot and a variant's key can leave it out
    /// without toolboxes.
    pub fn new(mut roster: Roster, allow_moves: bool, unpriced: &[u8]) -> CardSession {
        for e in &mut roster.people {
            if e.training_base_luck.is_none() {
                e.training_base_luck = Some(e.luck);
            }
        }
        let people: Vec<usize> = (0..roster.len())
            .filter(|&i| roster.company_of[i].is_some_and(|c| roster.planned.contains(&c)))
            .collect();
        let mut positions = vec![None; roster.len()];
        for (k, &i) in people.iter().enumerate() {
            positions[i] = Some(k);
        }
        let unpriced = unpriced
            .iter()
            .filter_map(|&id| crate::traits::TRAITS.get(id as usize))
            .fold(TraitSet::EMPTY, |set, &t| set.with(t));
        let planned_recruitment =
            roster.planned.iter().any(|&c| roster.companies[c].scouting.is_some());
        let projection_end = roster.projection_hours.unwrap_or(roster.timeline_end);
        CardSession {
            roster,
            projection_end,
            people,
            positions,
            allow_moves,
            unpriced,
            planned_recruitment,
            state_numbers: HashMap::new(),
            states: Vec::new(),
            caches: RefCell::new(Caches {
                projections: Recent::new(PROJECTIONS_KEPT),
                group_keys: HashMap::new(),
                variant_keys: HashMap::new(),
                cards: Vec::new(),
                card_buckets: FastMap::default(),
                options: Vec::new(),
                added_keys: HashMap::new(),
                projector: CompanyProjector::default(),
            }),
        }
    }

    pub fn people(&self) -> &[usize] {
        &self.people
    }

    /// A plan of a state, by its index in the state's plans.
    pub fn plan(&self, state: u32, index: usize) -> Option<&Plan> {
        self.states.get(state as usize).and_then(|st| st.plans.get(index))
    }

    /// The state's plans: the local plans, and the tool choices on top.
    fn build_state(&self, subject: usize, tools: &[Option<usize>]) -> State {
        let roster = &self.roster;
        let people = &self.people;
        let company = |e: usize| roster.company_of[e].unwrap_or(usize::MAX);
        let movable = |e: usize| self.allow_moves && !roster.locked[e];
        let mut count = vec![0.0; roster.companies.len()];
        for &e in people {
            count[company(e)] += 1.0;
        }
        let disabled = |c: usize| roster.companies[c].disabled;
        let room = |c: usize| count[c] < roster.capacity[c];
        let mut menu: Vec<(PlanKind, Vec<Move>)> = vec![(PlanKind::Stay, Vec::new())];
        let mut seen: HashSet<Vec<Move>> = HashSet::new();
        let mut add = |kind: PlanKind, mut changes: Vec<Move>| {
            // A swap's two moves in one order, so it is offered once.
            if changes.len() == 2 && changes[1].employee < changes[0].employee {
                changes.swap(0, 1);
            }
            if seen.insert(changes.clone()) {
                menu.push((kind, changes));
            }
        };
        let moves = |e: usize, add: &mut dyn FnMut(PlanKind, Vec<Move>)| {
            if !movable(e) {
                return;
            }
            for &c in &roster.planned {
                if c != company(e) && !disabled(c) && room(c) {
                    add(PlanKind::Move, vec![Move { employee: e, company: c }]);
                }
            }
        };
        let swaps = |e: usize, add: &mut dyn FnMut(PlanKind, Vec<Move>)| {
            if !movable(e) {
                return;
            }
            for &f in people {
                if movable(f)
                    && company(f) != company(e)
                    && !(disabled(company(e)) && disabled(company(f)))
                {
                    add(
                        PlanKind::Swap,
                        vec![
                            Move { employee: e, company: company(f) },
                            Move { employee: f, company: company(e) },
                        ],
                    );
                }
            }
        };
        moves(subject, &mut add);
        swaps(subject, &mut add);
        let home = company(subject);
        let peers: Vec<usize> =
            people.iter().copied().filter(|&e| e != subject && company(e) == home).collect();
        for &e in &peers {
            moves(e, &mut add);
        }
        for &e in people {
            if company(e) != home && movable(e) && !disabled(home) && room(home) {
                add(PlanKind::Move, vec![Move { employee: e, company: home }]);
            }
        }
        for &e in &peers {
            swaps(e, &mut add);
        }
        let menu_total = menu.len();
        menu.truncate(PLAN_CAP);

        // Each plan with the tools as they are (or back to inventory when
        // they don't fit), a swap with tools swapped too, the subject with
        // no tool, and the subject with each compatible registered tool,
        // its donor taking the subject's tool if that fits.
        let tool = |e: usize| tools.get(e).copied().flatten();
        let position = |e: usize| self.positions[e].unwrap_or(0);
        let available: Vec<usize> = (0..roster.tools.len())
            .filter(|&t| {
                roster.tools[t].tool.hours > 0.0
                    && match roster.tools[t].holder {
                        Holder::Free => true,
                        Holder::Employee(i) => self.positions[i].is_some(),
                        Holder::Missing => false,
                    }
            })
            .collect();
        let mut seen: HashSet<PlanKey> = HashSet::new();
        let mut queues: Vec<Vec<Plan>> = Vec::new();
        for (kind, changes) in menu {
            let mut queue = Vec::new();
            let company_of = |x: usize| {
                changes.iter().find(|m| m.employee == x).map_or(company(x), |m| m.company)
            };
            let mut push = |kind: PlanKind, equipment: Vec<Option<usize>>| {
                let key = PlanKey { changes: changes.clone(), equipment: equipment.clone() };
                if seen.insert(key) {
                    queue.push(Plan { kind, changes: changes.clone(), equipment });
                }
            };
            let equipment: Vec<Option<usize>> = people
                .iter()
                .map(|&x| {
                    tool(x).filter(|&t| {
                        roster.compatible(t, company_of(x)) || company_of(x) == company(x)
                    })
                })
                .collect();
            push(kind, equipment.clone());
            if kind == PlanKind::Swap {
                let (a, b) = (changes[0].employee, changes[1].employee);
                let mut swapped = equipment.clone();
                swapped[position(a)] = tool(b);
                swapped[position(b)] = tool(a);
                for id in [a, b] {
                    if swapped[position(id)].is_some_and(|t| !roster.compatible(t, company_of(id)))
                    {
                        swapped[position(id)] = None;
                    }
                }
                push(kind, swapped);
            }
            let kind = if kind == PlanKind::Stay { PlanKind::Tool } else { kind };
            let me = position(subject);
            let mut bare = equipment.clone();
            bare[me] = None;
            push(kind, bare);
            for &t in &available {
                if !roster.compatible(t, company_of(subject)) || equipment[me] == Some(t) {
                    continue;
                }
                let mut next = equipment.clone();
                next[me] = Some(t);
                if let Some(d) = (0..people.len()).find(|&k| equipment[k] == Some(t)) {
                    next[d] =
                        equipment[me].filter(|&old| roster.compatible(old, company_of(people[d])));
                }
                push(kind, next);
            }
            queues.push(queue);
        }
        let total = (menu_total as f64).max(queues.iter().map(|q| q.len()).sum::<usize>() as f64);
        let mut plans = Vec::new();
        let mut queues: Vec<std::vec::IntoIter<Plan>> =
            queues.into_iter().map(Vec::into_iter).collect();
        while plans.len() < PLAN_CAP {
            let mut any = false;
            for q in &mut queues {
                if plans.len() >= PLAN_CAP {
                    break;
                }
                if let Some(p) = q.next() {
                    plans.push(p);
                    any = true;
                }
            }
            if !any {
                break;
            }
        }
        let n = plans.len();
        State {
            subject,
            plans,
            total,
            rankings: RefCell::default(),
            quotes: RefCell::default(),
            shifts: RefCell::default(),
            stays: RefCell::default(),
            later_double_downs: RefCell::default(),
            added_paths: RefCell::default(),
            layouts: RefCell::new(vec![None; n]),
            stay_tools: OnceCell::new(),
        }
    }

    /// `price(subjectId, cards, options)`, after the facade's checks.
    /// The subject as priced: their record with the numbers of `e`, which
    /// differ from the record's only where the subject's is unknown (and the
    /// options or defaults give it). The wage `validate` requires is the
    /// record's when `e` has none.
    fn priced_record(&self, subject: usize, e: &RulesEmployee) -> EmployeeRecord {
        let mut record = self.roster.people[subject].clone();
        record.age = e.age;
        record.retire_in_days = e.retire_in_days;
        record.production = e.production;
        record.trait_production = e.trait_production;
        record.responsibility = e.responsibility;
        record.luck = e.luck;
        record.potential_left = Some(e.potential_left);
        if let Some(wage) = e.wage {
            record.wage = wage;
        }
        record.climber_raise = e.climber_raise.unwrap_or(0.0);
        record
    }

    /// A plan's companies, each with its members and the tool each starts
    /// with, and their tool timelines (`handoffs`), the spares being the
    /// tools the plan leaves out.
    fn plan_lines(&self, plan: &Plan) -> (Vec<CompanyGroup>, Vec<Vec<Vec<ToolSpan>>>) {
        let roster = &self.roster;
        let company_of = |x: usize| {
            plan.changes
                .iter()
                .find(|m| m.employee == x)
                .map(|m| m.company)
                .or(roster.company_of[x])
        };
        let tool_in = |x: usize| self.positions[x].and_then(|k| plan.equipment[k]);
        let groups: Vec<CompanyGroup> = roster
            .planned
            .iter()
            .map(|&company| {
                let members: Vec<MemberTool> = (0..roster.len())
                    .filter(|&x| company_of(x) == Some(company))
                    .map(|x| MemberTool { employee: x, tool: tool_in(x) })
                    .collect();
                CompanyGroup { company, members }
            })
            .collect();
        let held: HashSet<usize> = plan.equipment.iter().flatten().copied().collect();
        let spares = (0..roster.tools.len()).filter(|t| {
            !held.contains(t)
                && match roster.tools[*t].holder {
                    Holder::Free => true,
                    Holder::Employee(i) => {
                        roster.company_of[i].is_some_and(|c| roster.planned.contains(&c))
                    }
                    Holder::Missing => false,
                }
        });
        let lines = roster.handoffs(roster.timeline_end, &groups, spares);
        (groups, lines)
    }

    /// The rules' inputs with the subject's tools as the price's stay hands
    /// them out (the tools it is given, a spare when one runs out, a
    /// retiring coworker's), which Handy and Improviser read. The subject's
    /// bonus is the one reported, with the record's own events: the tools'
    /// part of it over the working life is left out here.
    fn with_stay_tools(
        &self,
        state: &State,
        mut employee: RulesEmployee,
        mut forecast_employee: RulesEmployee,
        mut context: Context,
    ) -> (RulesEmployee, RulesEmployee, Context) {
        employee.tool_events = Rc::new([]);
        forecast_employee.tool_events = Rc::new([]);
        let line = state.stay_tools.get_or_init(|| {
            let (groups, lines) = self.plan_lines(&state.plans[0]);
            groups.iter().zip(lines).find_map(|(group, lines)| {
                let at = group.members.iter().position(|m| m.employee == state.subject)?;
                Some(
                    lines[at]
                        .iter()
                        .map(|x| ToolStretch(x.from, x.to, self.roster.tools[x.tool].tool.bonus))
                        .collect(),
                )
            })
        });
        if let Some(line) = line {
            let mut situation = (*context.situation).clone();
            situation.tool_line = Some(line.clone());
            context.situation = Rc::new(situation);
        }
        (employee, forecast_employee, context)
    }

    pub fn price(&mut self, inputs: Inputs) -> Result<Priced, Fail> {
        if !self.roster.numbers_known {
            return Err(Fail::UnknownNumbers);
        }
        let Inputs { subject, tools, budget, feed, employee, forecast_employee, context, cards } =
            inputs;
        let key = (subject, tools);
        let state_number = match self.state_numbers.get(&key) {
            Some(&n) => n,
            None => {
                let state = Rc::new(self.build_state(subject, &key.1));
                self.states.push(state);
                let n = (self.states.len() - 1) as u32;
                self.state_numbers.insert(key, n);
                n
            }
        };
        let state = self.states[state_number as usize].clone();
        let (employee, forecast_employee, context) =
            self.with_stay_tools(&state, employee, forecast_employee, context);
        let toolbox = self.roster.toolbox_value != 0.0;
        let pp_value = context.pp_value.unwrap_or(1.0);
        let record = self.priced_record(subject, &employee);
        let options = PriceOptions { employee, forecast_employee, context };
        let (options_number, options, memo, forecast_memo) = {
            let mut caches = self.caches.borrow_mut();
            let list = &mut caches.options;
            let n = match list.iter().position(|x| *x.0 == options) {
                Some(n) => n,
                None => {
                    // The rules' work is pure: the forecasts share it when
                    // their employee is the same.
                    let memo: Rc<Memo> = Rc::default();
                    let forecast_memo = if options.employee == options.forecast_employee {
                        memo.clone()
                    } else {
                        Rc::default()
                    };
                    list.push((Rc::new(options), memo, forecast_memo));
                    list.len() - 1
                }
            };
            let (options, memo, forecast_memo) = list[n].clone();
            (n as u32, options, memo, forecast_memo)
        };
        let pricer = Pricer {
            session: self,
            state: &state,
            toolbox,
            employee: &options.employee,
            forecast_employee: &options.forecast_employee,
            context: &options.context,
            memo,
            forecast_memo,
            pp_value,
            budget: budget.filter(|b| b.is_finite()).unwrap_or(80_000.0),
            feed: feed.0,
            options: options_number,
            used: Cell::new(0.0),
            variants: RefCell::default(),
            path: OnceCell::new(),
            cram_path: OnceCell::new(),
            cram_stays: OnceCell::new(),
            later_cram_cost: OnceCell::new(),
        };
        let base = pricer.base_variant(record);
        let priced = pricer.run(&base, &cards)?;
        Ok(Priced { state: state_number, ..priced })
    }
}

/// A variant of the subject: the projection's record and its key, and a
/// coworker a Study buddy gave a point (`peer`).
struct Variant {
    record: EmployeeRecord,
    key: u32,
    peer: Option<Peer>,
}

/// A coworker's record once a Study buddy gave them its point, and their
/// place in the roster.
#[derive(Clone)]
struct Peer {
    employee: usize,
    record: Rc<EmployeeRecord>,
}

struct Pricer<'a> {
    session: &'a CardSession,
    state: &'a State,
    toolbox: bool,
    employee: &'a RulesEmployee,
    forecast_employee: &'a RulesEmployee,
    context: &'a Context,
    memo: Rc<Memo>,
    forecast_memo: Rc<Memo>,
    pp_value: f64,
    budget: f64,
    feed: bool,
    /// The number its quotes are kept by: its `PriceOptions`' in the
    /// session, or, with `ADDED`, those and the trainings added to its path
    /// (`with_added`).
    options: u32,
    used: Cell<f64>,
    /// A layout's projection of the subject's company, by (plan, variant key).
    variants: RefCell<HashMap<(usize, u32), Rc<Projection>>>,
    /// The subject once the trainings left are taken (`path`).
    path: OnceCell<Option<Rc<PricePath>>>,
    /// The same once a Cram has taken one of them (`cram_path`).
    cram_path: OnceCell<Option<Rc<PricePath>>>,
    /// The later pool's path cards for the employee a Cram leaves
    /// (`cram_stays`).
    cram_stays: OnceCell<Rc<rules::Stays>>,
    /// The training a Cram takes away in such a hand (`later_cram_cost`).
    later_cram_cost: OnceCell<f64>,
}

/// The subject once the trainings left are taken: the rules' employee and
/// the variant, with the share of the trainings taken by each day.
struct PricePath {
    employee: RulesEmployee,
    base: Variant,
    shares: Vec<f64>,
    step: rules::PathStep,
    count: f64,
    /// The chance each training left takes a card (`rules::later_hands`),
    /// where a trait compares Production (`rules::production_compared`), and
    /// where the subject's path stops short of one (`rules::path_stop`).
    stops: Option<rules::PathStops>,
}

/// What a price's quotes are measured from, both for this price's numbers:
/// the state's ranking (its best plan and short menu), and the subject's
/// value where they are.
struct Baseline {
    ranking: Rc<Ranking>,
    stay: f64,
}

impl Pricer<'_> {
    fn roster(&self) -> &Roster {
        &self.session.roster
    }

    /// A variant's key: everything a variant can change in the record the
    /// projection reads (the rest is the subject's own). Traits that change
    /// no projection here (`Roster::idle_traits`) are left out, and Luck
    /// without toolboxes (see `CardSession::new`).
    fn variant_key(&self, record: &EmployeeRecord, peer: Option<&Peer>) -> u32 {
        let idle = self.roster().idle_traits;
        let mut words = vec![record.id as u64];
        if let Some(p) = peer {
            let r = &p.record;
            words.push(NONE - 2);
            words.push(p.employee as u64);
            words.extend(
                [r.production, r.responsibility, r.luck, r.wage, r.climber_raise].map(f64::to_bits),
            );
        }
        for t in &record.traits {
            if t.id.is_some_and(|t| idle.has(t)) {
                continue;
            }
            words.push(t.id.map_or(NONE - 1, |t| t as u64));
            words.push(t.arg as u64);
        }
        words.push(NONE);
        words.push(if self.toolbox { record.luck.to_bits() } else { NONE });
        let known = |x: Option<f64>| x.map_or(NONE, f64::to_bits);
        words.push(known(record.potential_left));
        words.extend(
            [
                record.production,
                record.trait_production,
                record.responsibility,
                record.wage,
                record.climber_raise,
                record.age,
            ]
            .map(f64::to_bits),
        );
        words.push(known(record.retire_in_days));
        key_number(&mut self.session.caches.borrow_mut().variant_keys, words)
    }

    fn base_variant(&self, record: EmployeeRecord) -> Variant {
        let key = self.variant_key(&record, None);
        Variant { record, key, peer: None }
    }

    /// The roster place of Study buddy `c`'s coworker, when they are on it.
    fn peer_of(&self, c: &Card) -> Option<usize> {
        let id = intern(c.coworker.as_deref()?);
        let people = &self.roster().people;
        (0..people.len()).find(|&x| people[x].id == id)
    }

    /// `variant` with the coworker of Study buddy `c` given its point, as
    /// the careers give it (`career::gain_record`); unchanged when the
    /// coworker isn't on the roster.
    fn with_peer(&self, variant: Variant, c: &Card) -> Variant {
        let (Some(stat), Some(employee)) = (c.stat, self.peer_of(c)) else { return variant };
        let mut record = self.roster().people[employee].clone();
        crate::career::gain_record(&mut record, stat, c.delta);
        let peer = Peer { employee, record: Rc::new(record) };
        let key = self.variant_key(&variant.record, Some(&peer));
        Variant { key, peer: Some(peer), ..variant }
    }

    /// `o.employee`: the subject after an outcome.
    fn variant(&self, base: &Variant, o: &rules::Outcome) -> Variant {
        let mut record = base.record.clone();
        if let Some(items) = &o.traits {
            record.traits = items
                .iter()
                .map(|it| match it {
                    OutcomeTrait::Held(i) => base.record.traits[*i].clone(),
                    OutcomeTrait::New { trait_id, arg } => TraitRecord::new(
                        Some(*trait_id),
                        arg.as_deref().filter(|a| !a.is_empty()).map_or(0, intern),
                    ),
                })
                .collect();
            record.update_flags();
        }
        for &rules::FieldChange { name, value } in &o.set {
            match name {
                "production" => record.production = value,
                "responsibility" => record.responsibility = value,
                "luck" => record.luck = value,
                "traitProduction" => record.trait_production = value,
                "wage" => record.wage = value,
                "climberRaise" => record.climber_raise = value,
                "potentialLeft" => record.potential_left = Some(value),
                "age" => record.age = value,
                "retireInDays" => record.retire_in_days = Some(value),
                _ => {}
            }
        }
        let key = self.variant_key(&record, base.peer.as_ref());
        Variant { record, key, peer: base.peer.clone() }
    }

    /// The plan's companies, members sorted and keyed with the subject as a
    /// gap (`layoutOf`).
    fn layout(&self, plan_index: usize) -> Rc<Layout> {
        if let Some(l) = self.state.layouts.borrow()[plan_index].clone() {
            return l;
        }
        let stay = if plan_index == 0 { None } else { Some(self.layout(0)) };
        let (groups, lines) = self.session.plan_lines(&self.state.plans[plan_index]);
        let mut caches = self.session.caches.borrow_mut();
        let groups: Vec<LayoutGroup> = groups
            .into_iter()
            .zip(lines)
            .map(|(group, lines)| {
                let gap = group.members.iter().position(|m| m.employee == self.state.subject);
                let mut words = vec![group.company as u64];
                let members: Vec<LayoutMember> = group
                    .members
                    .into_iter()
                    .zip(lines)
                    .enumerate()
                    .map(|(k, (member, line))| {
                        words.push(if gap == Some(k) { NONE } else { member.employee as u64 });
                        words.push(line.len() as u64);
                        for x in &line {
                            words.extend([x.tool as u64, x.from.to_bits(), x.to.to_bits()]);
                        }
                        LayoutMember { employee: member.employee, tool: member.tool, line }
                    })
                    .collect();
                LayoutGroup {
                    company: group.company,
                    members,
                    gap,
                    key: key_number(&mut caches.group_keys, words),
                }
            })
            .collect();
        drop(caches);
        let touched = stay.map_or_else(Vec::new, |stay| {
            (0..groups.len()).filter(|&i| groups[i].key != stay.groups[i].key).collect()
        });
        let layout = Rc::new(Layout { groups, touched, fixed: OnceCell::new() });
        self.state.layouts.borrow_mut()[plan_index] = Some(layout.clone());
        layout
    }

    /// A group's projection: from the cache, the older generation (moved up),
    /// or projected.
    fn project_group(
        &self,
        group: &LayoutGroup,
        variant: Option<&Variant>,
    ) -> Result<Rc<Projection>, Fail> {
        let key = (group.key, variant.map_or(u32::MAX, |v| v.key));
        let mut caches = self.session.caches.borrow_mut();
        if let Some(projection) = caches.projections.get(&key) {
            return Ok(projection);
        }
        let projection = {
            let used = self.used.get() + 1.0;
            self.used.set(used);
            if used > self.budget {
                return Err(Fail::Budget);
            }
            let gap = group
                .gap
                .zip(variant)
                .map(|(member, variant)| Gap { member, record: &variant.record });
            let peer = variant.and_then(|v| v.peer.as_ref()).and_then(|p| {
                let member = group.members.iter().position(|m| m.employee == p.employee)?;
                Some(Gap { member, record: &p.record })
            });
            // A Health kick keeps the subject on past the session's horizon,
            // the longest working life in the team: their company is
            // projected until they retire (at most 47 days), those days
            // landing on the horizon's last.
            let end = self.session.projection_end;
            let longer = gap
                .filter(|_| self.roster().projection_hours.is_none())
                .map(|gap| (working_days(gap.record).ceil() * 24.0).min(47.0 * 24.0))
                .filter(|&hours| hours > end);
            let caches = &mut *caches;
            let projected = self.roster().project(
                &mut caches.projector,
                longer.unwrap_or(end),
                group.company,
                &group.members,
                gap,
                peer,
                0.0,
            );
            let people = &self.roster().people;
            let mut projection = projection_of(
                projected,
                group.members.iter().enumerate().map(|(k, member)| {
                    let at_gap = gap.filter(|gap| gap.member == k);
                    let e = match at_gap.or(peer.filter(|peer| peer.member == k)) {
                        Some(gap) => gap.record,
                        None => &people[member.employee],
                    };
                    ProjectedMember {
                        id: e.id,
                        employee: member.employee,
                        subject: at_gap.is_some(),
                        working_days: working_days(e),
                    }
                }),
            );
            if longer.is_some() {
                let days = day_count(end);
                for by_day in [&mut projection.daily, &mut projection.worked] {
                    let past: f64 = by_day.iter().skip(days).sum();
                    by_day.truncate(days);
                    if let Some(last) = by_day.last_mut() {
                        *last += past;
                    }
                }
            }
            Rc::new(projection)
        };
        caches.projections.insert(key, projection.clone());
        Ok(projection)
    }

    /// The layout's companies without the subject, projected once per
    /// layout.
    fn fixed_groups(&self, layout: &Layout) -> Result<Rc<FixedGroups>, Fail> {
        if let Some(fixed) = layout.fixed.get() {
            return Ok(fixed.clone());
        }
        let mut projections = Vec::with_capacity(layout.groups.len());
        for group in &layout.groups {
            projections.push(if group.gap.is_none() {
                Some(self.project_group(group, None)?)
            } else {
                None
            });
        }
        let subject_group =
            layout.groups.iter().position(|g| g.gap.is_some()).ok_or(Fail::NotPlanned)?;
        // The subject is in one company: every other group is projected.
        let value_before =
            projections[..subject_group].iter().flatten().fold(0.0, |v, p| v + p.value);
        let values_after =
            projections[subject_group + 1..].iter().flatten().map(|p| p.value).collect();
        let fixed = Rc::new(FixedGroups { projections, subject_group, value_before, values_after });
        Ok(layout.fixed.get_or_init(|| fixed).clone())
    }

    /// `project(variant, plan)`: only the subject's company changes with
    /// the variant; the others are projected once per layout and summed in
    /// company order around it.
    fn project(&self, variant: &Variant, plan_index: usize) -> Result<PlanProjection, Fail> {
        let layout = self.layout(plan_index);
        let fixed = self.fixed_groups(&layout)?;
        let found = self.variants.borrow().get(&(plan_index, variant.key)).cloned();
        let subject = match found {
            Some(subject) => subject,
            None => {
                let subject =
                    self.project_group(&layout.groups[fixed.subject_group], Some(variant))?;
                self.variants.borrow_mut().insert((plan_index, variant.key), subject.clone());
                subject
            }
        };
        let mut value = if fixed.subject_group != 0 {
            fixed.value_before + subject.value
        } else {
            subject.value
        };
        for x in &fixed.values_after {
            value += x;
        }
        // A Study buddy's coworker the plan has in another company: that
        // company projected with their point too.
        let peer = match &variant.peer {
            Some(p) => {
                let at = layout.groups.iter().position(|g| {
                    g.gap.is_none() && g.members.iter().any(|m| m.employee == p.employee)
                });
                match at {
                    Some(at) => {
                        let projected = self.project_group(&layout.groups[at], Some(variant))?;
                        value += projected.value
                            - fixed.projections[at].as_ref().map_or(0.0, |x| x.value);
                        Some((at, projected))
                    }
                    None => None,
                }
            }
            None => None,
        };
        Ok(PlanProjection { value, layout, fixed, subject, peer })
    }

    /// `best(variant, plans)`: the plan worth most for the variant that
    /// pushes nobody newly below their quitting threshold. With `scores`,
    /// also each plan's value, in `plans`' order.
    fn best(
        &self,
        variant: &Variant,
        plans: &[usize],
        mut scores: Option<&mut Vec<f64>>,
    ) -> Result<Best, Fail> {
        let stay = self.project(variant, 0)?;
        let mut result = Best { value: stay.value, plan: 0, projection: stay.clone() };
        let mut stay_happiness: Option<HashMap<u32, f64>> = None;
        for &plan_index in plans {
            if self.state.plans[plan_index].kind == PlanKind::Stay {
                if let Some(s) = scores.as_deref_mut() {
                    s.push(stay.value);
                }
                continue;
            }
            let projected = self.project(variant, plan_index)?;
            if let Some(s) = scores.as_deref_mut() {
                s.push(projected.value);
            }
            if projected.value <= result.value + EPS {
                continue;
            }
            let stay_happiness = stay_happiness.get_or_insert_with(|| {
                let mut m = HashMap::new();
                for row in stay.rows() {
                    m.insert(row.id, row.min_happiness);
                }
                m
            });
            let people = &self.roster().people;
            let risky = projected.layout.touched.iter().any(|&i| {
                projected.group(i).rows.iter().any(|row| {
                    let who = if row.subject { &variant.record } else { &people[row.employee] };
                    let threshold = if has_trait(who, Trait::FlightRisk) { 50.0 } else { 30.0 };
                    !has_trait(who, Trait::Anchor)
                        && row.min_happiness < threshold
                        && stay_happiness.get(&row.id).is_some_and(|&h| h >= threshold)
                })
            });
            if !risky {
                result = Best { value: projected.value, plan: plan_index, projection: projected };
            }
        }
        Ok(result)
    }

    /// The short menu for forecasts (`screened`): the stay plan, the
    /// ranking's best, and its highest-scored plans overall and at each place.
    fn screened<'r>(&self, ranking: &'r Ranking) -> &'r [usize] {
        ranking.screened.get_or_init(|| {
            let n = self.state.plans.len();
            let scores = &ranking.scores;
            let mut ranked: Vec<usize> = (1..n).collect();
            sort_places(&mut ranked, &|a, b| scores[b].total_cmp(&scores[a]));
            let mut keep = vec![false; n];
            keep[0] = true;
            keep[ranking.best.plan] = true;
            for &p in ranked.iter().take(SCREEN_TOP) {
                keep[p] = true;
            }
            let subject = self.state.subject;
            let me = self.session.positions[subject].unwrap_or(0);
            let mut seen: HashMap<(Option<usize>, Option<usize>), usize> = HashMap::new();
            for &p in &ranked {
                let plan = &self.state.plans[p];
                let place = (
                    plan.changes
                        .iter()
                        .find(|m| m.employee == subject)
                        .map(|m| m.company)
                        .or(self.roster().company_of[subject]),
                    plan.equipment[me],
                );
                let k = seen.entry(place).or_insert(0);
                if *k < SCREEN_PER_PLACE {
                    keep[p] = true;
                    *k += 1;
                }
            }
            (0..n).filter(|&p| keep[p]).collect()
        })
    }

    /// A card's number in the session (cards compare by value): the next
    /// free one if it is new.
    fn card_number(&self, card: &Card) -> u32 {
        let caches = &mut *self.session.caches.borrow_mut();
        let numbers = caches.card_buckets.entry(card.bucket()).or_default();
        if let Some(&i) = numbers.iter().find(|&&i| caches.cards[i as usize] == *card) {
            return i;
        }
        caches.cards.push(card.clone());
        let i = (caches.cards.len() - 1) as u32;
        numbers.push(i);
        i
    }

    /// The state's ranking for the base variant: every plan projected for
    /// it on its first price.
    fn ranking(&self, base: &Variant) -> Result<Rc<Ranking>, Fail> {
        if let Some(ranking) = self.state.rankings.borrow().get(&base.key) {
            return Ok(ranking.clone());
        }
        let all: Vec<usize> = (0..self.state.plans.len()).collect();
        let mut scores = Vec::with_capacity(all.len());
        let best = self.best(base, &all, Some(&mut scores))?;
        let ranking = Rc::new(Ranking { best, scores, screened: OnceCell::new() });
        self.state.rankings.borrow_mut().insert(base.key, ranking.clone());
        Ok(ranking)
    }

    fn run(&self, base: &Variant, cards: &[Card]) -> Result<Priced, Fail> {
        let baseline =
            Baseline { ranking: self.ranking(base)?, stay: self.project(base, 0)?.value };
        let mut quotes = Vec::with_capacity(cards.len());
        for card in cards {
            let menu = if self.feed { Menu::Short } else { Menu::Full };
            quotes.push(self.quote(base, card, self.card_number(card), menu, &baseline)?);
        }
        let best = &baseline.ranking.best;
        let mut warnings = Vec::new();
        for row in best.projection.rows() {
            if row.min_happiness < 30.0 {
                warnings.push(row.employee);
            }
        }
        Ok(Priced {
            state: 0,
            quotes,
            baseline: best.plan,
            tested: self.state.plans.len(),
            total: self.state.total,
            projections: self.used.get(),
            warnings,
        })
    }

    /// `path`: the subject once the trainings left are taken, later Second
    /// Winds counted (`rules::later_hands`), each adding what an average
    /// later training does (`rules::path_step`). None without trainings
    /// left or later trainings to count.
    fn path(&self, base: &Variant) -> Option<Rc<PricePath>> {
        self.path
            .get_or_init(|| self.path_from(base, self.forecast_employee, &self.forecast_memo, &[]))
            .clone()
    }

    /// `cram_path`: the path once a Cram takes the last training left
    /// (`rules::crammed`), for the Cram's own outcomes.
    fn cram_path(&self, base: &Variant) -> Option<Rc<PricePath>> {
        self.cram_path
            .get_or_init(|| {
                let (forecast, memo) = rules::crammed(self.forecast_employee, &self.forecast_memo);
                self.path_from(base, &forecast, memo, &[])
            })
            .clone()
    }

    /// `f` on this price with the chance of each training from the next
    /// `added` to its path (`rules::Dealt::added`): its quotes kept apart
    /// under a number of their own, the paths with them kept by the state.
    fn with_added<T>(
        &self,
        base: &Variant,
        added: &[f64],
        f: impl FnOnce(&Pricer) -> Result<T, Fail>,
    ) -> Result<T, Fail> {
        let number = {
            let mut words = vec![u64::from(self.options)];
            words.extend(added.iter().map(|x| x.to_bits()));
            key_number(&mut self.session.caches.borrow_mut().added_keys, words) | ADDED
        };
        let kept = self.state.added_paths.borrow().get(&number).cloned();
        let (path, cram_path) = match kept {
            Some(paths) => paths,
            None => {
                let (e, memo) = (self.forecast_employee, &*self.forecast_memo);
                let path = self.path_from(base, e, memo, added);
                let (crammed, memo) = rules::crammed(e, memo);
                let paths = (path, self.path_from(base, &crammed, memo, added));
                self.state.added_paths.borrow_mut().insert(number, paths.clone());
                paths
            }
        };
        let alt = Pricer {
            memo: self.memo.clone(),
            forecast_memo: self.forecast_memo.clone(),
            options: number,
            used: Cell::new(0.0),
            variants: RefCell::new(std::mem::take(&mut *self.variants.borrow_mut())),
            path: OnceCell::from(path),
            cram_path: OnceCell::from(cram_path),
            cram_stays: OnceCell::new(),
            later_cram_cost: OnceCell::new(),
            ..*self
        };
        let r = f(&alt);
        self.used.set(self.used.get() + alt.used.get());
        *self.variants.borrow_mut() = alt.variants.into_inner();
        r
    }

    /// The path of the forecasts' employee `forecast`, with the chance of
    /// each training from the next `added` to it (`with_added`): a path
    /// even where the employee has no training left of their own.
    fn path_from(
        &self,
        base: &Variant,
        forecast: &RulesEmployee,
        memo: &rules::Memo,
        added: &[f64],
    ) -> Option<Rc<PricePath>> {
        let step = if added.is_empty() {
            rules::path_end(forecast, self.context, memo)?;
            rules::path_step(forecast, self.context, memo)
        } else {
            Some(rules::path_step(forecast, self.context, memo))
                .filter(|s| *s != rules::PathStep::default())?
        };
        let mut hands = rules::later_hands(forecast, self.context, memo);
        if hands.len() < added.len() {
            hands.resize(added.len(), 0.0);
        }
        for (hand, more) in hands.iter_mut().zip(added) {
            *hand += more;
        }
        let count: f64 = hands.iter().sum();
        let rate = rules::rate_of(forecast);
        let stops = rules::path_stops(self.employee, self.context, &step, &hands);
        let stop = stops.as_ref().and_then(|s| s.stop);
        let employee = rules::path_employee_stopped(self.employee, &step, count, stop);
        let mut record = base.record.clone();
        record.production = employee.production;
        record.responsibility = employee.responsibility;
        if let Some(wage) = employee.wage {
            record.wage = wage;
        }
        if let Some(raise) = employee.climber_raise {
            record.climber_raise = raise;
        }
        let days = day_count(self.session.projection_end);
        let away = rules::away_days(forecast);
        let shares = (0..days).map(|d| rules::path_share(&hands, rate, d as f64, away)).collect();
        let base = self.base_variant(record);
        Some(Rc::new(PricePath { employee, base, shares, step, count, stops }))
    }

    /// What each outcome `outs` of a card adds to the comparisons over the
    /// chances of the points its path rises, beyond the subject's own path
    /// (`rules::outcome_spreads`), in PP, from where each meets the
    /// coworkers (`paths`). Nothing where no trait compares Production.
    fn spreads(
        &self,
        path: Option<&PricePath>,
        c: &Card,
        outs: &[Outcome],
        paths: Option<&[rules::OutcomePath]>,
    ) -> Vec<f64> {
        let Some((path, Some(stops), Some(paths))) = path.map(|p| (p, &p.stops, paths)) else {
            return vec![0.0; outs.len()];
        };
        let (e, ctx) = (self.employee, self.context);
        rules::outcome_spreads(e, ctx, c, &path.step, path.count, stops, outs, paths)
    }

    /// An outcome's spread (`spreads`: `outcome` of it, beyond the
    /// subject's own path) where it is valued on plan `plan` against the
    /// baseline on plan `base_plan`. The comparisons are with the coworkers
    /// the subject has now: each side counts its own path's only on a plan
    /// that keeps the subject with them (`keeps_coworkers`).
    fn spread_on(
        &self,
        path: Option<&PricePath>,
        outcome: f64,
        plan: usize,
        base_plan: usize,
    ) -> f64 {
        let (now, base) = (self.keeps_coworkers(plan), self.keeps_coworkers(base_plan));
        if now == base {
            return if now { outcome } else { 0.0 };
        }
        let own = match path.and_then(|p| p.stops.as_ref().map(|s| (p, s))) {
            Some((p, stops)) => rules::own_spread(self.employee, self.context, &p.step, stops),
            None => return 0.0,
        };
        if now { outcome + own } else { -own }
    }

    /// Whether plan `plan` keeps the subject in their company with the
    /// coworkers they have there now (the stay plan's).
    fn keeps_coworkers(&self, plan: usize) -> bool {
        let team = |plan: usize| {
            let layout = self.layout(plan);
            let group = layout.groups.iter().find(|g| g.gap.is_some())?;
            let mut members: Vec<usize> = group.members.iter().map(|m| m.employee).collect();
            members.sort_unstable();
            Some((group.company, members))
        };
        plan == 0 || team(plan) == team(0)
    }

    /// Where each outcome `outs` of a card meets the coworkers on `path`
    /// (`rules::outcome_paths`); None where no trait compares Production.
    fn outcome_paths(
        &self,
        path: Option<&PricePath>,
        outs: &[Outcome],
    ) -> Option<Vec<rules::OutcomePath>> {
        let path = path?;
        let stops = path.stops.as_ref()?;
        Some(rules::outcome_paths(self.employee, self.context, &path.step, stops, outs))
    }

    /// Card `c`'s outcomes `outs` taken at the end of `path`. Where the
    /// path, or the one from an outcome, stops short of a comparison
    /// (`PricePath::stops`), each outcome takes the later trainings from its
    /// own stats, as far as its own stop (`rules::path_outcome`; `paths`,
    /// `outcome_paths`). Otherwise the card is taken at the path's end, a
    /// Negotiation or Long contract from the expectation it lowers
    /// (`rules::lowered_end`).
    fn path_ends(
        &self,
        path: &PricePath,
        c: &Card,
        outs: &[Outcome],
        paths: Option<&[rules::OutcomePath]>,
    ) -> Option<Vec<Outcome>> {
        let (step, count) = (&path.step, path.count);
        let stopped = path
            .stops
            .as_ref()
            .zip(paths)
            .and_then(|(stops, paths)| rules::stopped_ends(step, count, stops, outs, paths));
        let ends: Vec<Outcome> = match stopped {
            Some(ends) => ends,
            None if rules::lowers_expectation(c.kind) => {
                outs.iter().map(|o| rules::lowered_end(o, step, count)).collect()
            }
            None => rules::card_outcomes(&path.employee, c, self.context),
        };
        Some(ends).filter(|ends| ends.len() == outs.len())
    }

    /// What `variant` on plan `plan` adds over `baseline` on its plan, with
    /// both taken along the path: each day counts at the path's end by the
    /// share of the trainings taken then.
    fn along_path(
        &self,
        now: (&PlanProjection, &PlanProjection),
        end: (&Variant, usize, usize),
        path: &PricePath,
    ) -> Result<f64, Fail> {
        Ok(self.along_path_worked(now, end, path, false)?.0)
    }

    /// `along_path`, and with `by_day` what it adds made on each day
    /// (`PlanProjection::worked`, the training values left out).
    fn along_path_worked(
        &self,
        now: (&PlanProjection, &PlanProjection),
        end: (&Variant, usize, usize),
        path: &PricePath,
        by_day: bool,
    ) -> Result<(f64, Vec<f64>), Fail> {
        let (variant, baseline) = now;
        let (end_variant, plan, base_plan) = end;
        let later = self.project(end_variant, plan)?;
        let later_base = self.project(&path.base, base_plan)?;
        let (a, b, c, d) = (variant.daily(), baseline.daily(), later.daily(), later_base.daily());
        let mut value = variant.value - baseline.value;
        for (day, &share) in path.shares.iter().enumerate() {
            if share != 0.0 {
                value += share * ((c[day] - d[day]) - (a[day] - b[day]));
            }
        }
        if !by_day {
            return Ok((value, Vec::new()));
        }
        let (a, b, c, d) =
            (variant.worked(), baseline.worked(), later.worked(), later_base.worked());
        let mut worked: Vec<f64> = a.iter().zip(b.iter()).map(|(a, b)| a - b).collect();
        for (day, &share) in path.shares.iter().enumerate() {
            if share != 0.0 {
                worked[day] += share * ((c[day] - d[day]) - (a[day] - b[day]));
            }
        }
        Ok((value, worked))
    }

    /// The later pool's path cards as Second Wind's later hands price them
    /// (`later_card`).
    fn stays(&self, base: &Variant, baseline: &Baseline) -> Result<Rc<rules::Stays>, Fail> {
        if let Some(s) = self.state.stays.borrow().get(&self.options) {
            return Ok(s.clone());
        }
        let mut cards = Vec::new();
        for card in
            rules::later_path_cards(self.forecast_employee, self.context, &self.forecast_memo)
        {
            if let Some(stay) = self.later_card(base, &card, baseline, rules::Dealt::default())? {
                cards.push((card, stay));
            }
        }
        let s = Rc::new(rules::Stays::new(cards));
        self.state.stays.borrow_mut().insert(self.options, s.clone());
        Ok(s)
    }

    /// `stays` for the employee a Cram leaves: the same cards at the same
    /// values, its later hands worked out apart.
    fn cram_stays(&self, base: &Variant, baseline: &Baseline) -> Result<Rc<rules::Stays>, Fail> {
        if let Some(s) = self.cram_stays.get() {
            return Ok(s.clone());
        }
        let s = Rc::new(self.stays(base, baseline)?.anew());
        Ok(self.cram_stays.get_or_init(|| s).clone())
    }

    /// A card of a later hand dealt `at` days from now, as Second Wind's,
    /// Cram's and Double down's are priced: at its quote where the subject
    /// stays, their company as it will be then, the coworkers who retire by
    /// then counted, from day `at` on (`counted_from`). A Second Wind in them
    /// adds nothing past the trainings counted. A Cram or Double down in
    /// them costs or adds a hand of the rules' pool: priced with these
    /// hands, its own quote would ask for itself. A boost held now is for
    /// the next hand only: later hands deal Double down as if none were held.
    /// In a hand a Second Wind adds (`at` on), Double down is priced with
    /// these hands (`later_double_down`), and a Cram, for a subject with no
    /// training left now, pays for the one it takes (`later_cram_cost`).
    /// A card the path counts (`rules::on_the_path`) in a hand dealt after
    /// trainings the path doesn't hold (`rules::Dealt::added`) is priced
    /// with them on it (`with_added`).
    fn later_card(
        &self,
        base: &Variant,
        card: &Card,
        baseline: &Baseline,
        dealt: rules::Dealt,
    ) -> Result<Option<f64>, Fail> {
        let at = dealt.at;
        if self.options & ADDED == 0
            && dealt.added.iter().any(|&x| x != 0.0)
            && rules::on_the_path(card)
        {
            let later = rules::Dealt { at, added: &[] };
            return self
                .with_added(base, dealt.added, |p| p.later_card(base, card, baseline, later));
        }
        let (e, ctx, memo) = (self.forecast_employee, self.context, &*self.forecast_memo);
        let even = |v: Option<f64>| v.map(|v| self.counted_from(v, None, at));
        match card.kind {
            Kind::SecondWind => Ok(even(rules::card_value(e, card, ctx, 0.0, memo))),
            Kind::DoubleDown if at > 0.0 => Ok(even(Some(self.later_double_down(base, baseline)?))),
            Kind::DoubleDown
                if !rules::offered(
                    &RulesEmployee { training_boost: false, ..self.employee.clone() },
                    card,
                    ctx,
                ) =>
            {
                Ok(None)
            }
            Kind::Cram => {
                let number = self.card_number(card);
                let q = self.quote(base, card, number, Menu::Stay, baseline)?;
                let cost = if at > 0.0 && e.potential_left < 1.0 {
                    self.later_cram_cost(base, baseline)?
                } else {
                    0.0
                };
                Ok(q.stay.map(|stay| self.counted_from(stay - cost, q.daily.as_deref(), at)))
            }
            Kind::DoubleDown => Ok(even(Some(rules::model_only(rules::double_down_value(
                e,
                ctx,
                1.0,
                &Price::Model,
                memo,
            ))))),
            // A bad trait's Rehab needs a hand after the card (`Quote::rehab`).
            _ => {
                let q = self.stay_quote(base, card, baseline)?;
                let rehab = if at > 0.0 { q.rehab } else { 0.0 };
                Ok(q.stay.map(|stay| self.counted_from(stay - rehab, q.daily.as_deref(), at)))
            }
        }
    }

    /// A Double down in a later hand priced from its day (one a Second Wind
    /// adds, or the one a Cram takes away), before its discount to that day:
    /// its next hand and an ordinary one at their cards' quotes where the
    /// subject stays, as its own quote prices them. Such a hand holds one
    /// only where a training follows it, so it is dealt and priced for an
    /// employee holding one after it, though the subject may have none left
    /// now.
    fn later_double_down(&self, base: &Variant, baseline: &Baseline) -> Result<f64, Fail> {
        if let Some(&v) = self.state.later_double_downs.borrow().get(&self.options) {
            return Ok(v);
        }
        let price = |card: &Card| self.later_card(base, card, baseline, rules::Dealt::default());
        let (e, ctx) = (self.forecast_employee, self.context);
        let value = if e.potential_left >= 1.0 {
            rules::double_down_value(e, ctx, 1.0, &Price::Given(&price), &self.forecast_memo)?
        } else {
            let e = RulesEmployee { potential_left: 1.0, ..e.clone() };
            rules::double_down_value(&e, ctx, 1.0, &Price::Given(&price), &Memo::default())?
        };
        self.state.later_double_downs.borrow_mut().insert(self.options, value);
        Ok(value)
    }

    /// The training a Cram in a hand a Second Wind adds takes away, for a
    /// subject with none left now: such a hand holds a Cram only where a
    /// training follows it, which its quote where the subject stays
    /// doesn't count.
    fn later_cram_cost(&self, base: &Variant, baseline: &Baseline) -> Result<f64, Fail> {
        if let Some(&v) = self.later_cram_cost.get() {
            return Ok(v);
        }
        let price = |card: &Card| self.later_card(base, card, baseline, rules::Dealt::default());
        let e = RulesEmployee { potential_left: 1.0, ..self.forecast_employee.clone() };
        let value =
            rules::cram_cost(&e, self.context, 1.0, &Price::Given(&price), &Memo::default())?;
        Ok(*self.later_cram_cost.get_or_init(|| value))
    }

    /// A card of the hand a Cram takes away, dealt `at` days from now
    /// (`rules::cram_cost`). Where the Cram leaves no training, dealt to the
    /// employee it leaves, at its quote where that employee stays
    /// (`Menu::Lost`: nothing after it), counted from day `at` on; a Second
    /// Wind in it as in any later hand. Where it leaves some, as in any
    /// later hand (`later_card`).
    fn lost_card(
        &self,
        base: &Variant,
        card: &Card,
        baseline: &Baseline,
        dealt: rules::Dealt,
    ) -> Result<Option<f64>, Fail> {
        let at = dealt.at;
        if card.kind == Kind::SecondWind || !rules::cram_leaves_none(self.forecast_employee) {
            return self.later_card(base, card, baseline, dealt);
        }
        let q = self.quote(base, card, self.card_number(card), Menu::Lost, baseline)?;
        Ok(q.stay.map(|stay| self.counted_from(stay, q.daily.as_deref(), at)))
    }

    /// `counted_from` over the subject's working days.
    fn counted_from(&self, stay: f64, daily: Option<&[f64]>, at: f64) -> f64 {
        let e = self.forecast_employee;
        counted_from((rules::working_days(e), rules::away_days(e)), stay, daily, at)
    }

    /// A card's quote where the subject stays. The feed prices every pool
    /// card on the short menu, which works out the same stay: it is asked
    /// for that one, so the card isn't worked out twice.
    fn stay_quote(
        &self,
        base: &Variant,
        card: &Card,
        baseline: &Baseline,
    ) -> Result<Rc<Quote>, Fail> {
        let menu = if self.feed { Menu::Short } else { Menu::Stay };
        self.quote(base, card, self.card_number(card), menu, baseline)
    }

    fn luck_delta(&self, o: &rules::Outcome) -> f64 {
        let base = self.employee.luck;
        let luck = o.set.iter().rev().find(|x| x.name == "luck").map_or(base, |x| x.value);
        luck - base
    }

    /// `quote(c, menu)`, measured from `baseline`.
    fn quote(
        &self,
        base: &Variant,
        c: &Card,
        card: u32,
        menu: Menu,
        baseline: &Baseline,
    ) -> Result<Rc<Quote>, Fail> {
        let key = (self.options, card, menu);
        if let Some(q) = self.state.quotes.borrow().get(&key) {
            return Ok(q.clone());
        }
        // The short menu's quote works out the same stay, but for Cram's
        // lost training (`later_card`).
        if menu == Menu::Stay
            && c.kind != Kind::Cram
            && let Some(q) = self.state.quotes.borrow().get(&(self.options, card, Menu::Short))
        {
            return Ok(q.clone());
        }
        let q = match c.kind {
            Kind::Reroll => {
                // The new hand takes this one's place, on the same day and
                // with the same trainings after it, so its cards are priced
                // as pool cards of this hand: the value at their quotes'
                // values, the stay at their stays.
                let outlook = |field: fn(&Quote) -> Option<f64>| {
                    let price = |card: &Card| {
                        let number = self.card_number(card);
                        Ok(field(&*self.quote(base, card, number, Menu::Short, baseline)?))
                    };
                    let outlook = rules::training_outlook(
                        self.employee,
                        self.context,
                        &Price::Given(&price),
                        1.0,
                        &self.memo,
                    )?;
                    Ok::<_, Fail>(outlook.value)
                };
                let value = outlook(|q| q.value)?;
                let stay = Some(outlook(|q| q.stay)?);
                Quote {
                    kind: QuoteKind::Reroll,
                    value: Some(value),
                    stay,
                    outcomes: Vec::new(),
                    plan: baseline.ranking.best.plan,
                    coverage: Coverage::FullMenu,
                    note: None,
                    unpriced: None,
                    daily: None,
                    rehab: 0.0,
                    cost: 0.0,
                }
            }
            // One past the potential's cap can't be taken: unpriced.
            Kind::SecondWind if rules::offered(self.employee, c, self.context) => {
                let price =
                    |card: &Card, dealt: rules::Dealt| self.later_card(base, card, baseline, dealt);
                let value = rules::second_wind_value(
                    self.forecast_employee,
                    c.gain,
                    self.context,
                    1.0,
                    &Price::Timed(&price),
                    &self.forecast_memo,
                )?;
                Quote {
                    kind: QuoteKind::SecondWind,
                    value: Some(value),
                    stay: Some(value),
                    outcomes: Vec::new(),
                    plan: 0,
                    coverage: Coverage::FullMenu,
                    note: None,
                    unpriced: None,
                    daily: None,
                    rehab: 0.0,
                    cost: 0.0,
                }
            }
            // Its trait and its +2 come together: where the subject stays,
            // the outcomes priced as one card (`priced`, the stay menu's).
            // On the short menu the planned moves' part is the traits' shifts
            // and the drills' apart, which the habits share.
            Kind::WildCard if menu != Menu::Full => {
                let stay_menu = if menu == Menu::Lost { Menu::Lost } else { Menu::Stay };
                let together = self.priced(base, c, stay_menu, baseline)?;
                let Some(stay) = together.stay else { return Ok(Rc::new(together)) };
                let value = if menu == Menu::Short {
                    let codes: Vec<Code> =
                        self.employee.traits().iter().map(|h| h.code.clone()).collect();
                    let traits = rules::eligible_traits(
                        &codes,
                        self.context.situation.gender.as_deref(),
                        &ALL_POLARITIES,
                    );
                    let (mut value, mut apart) = (0.0, 0.0);
                    for &t in &traits {
                        let shift = self.trait_shift(base, t, baseline)?;
                        value += shift.value / traits.len() as f64;
                        apart += shift.stay / traits.len() as f64;
                    }
                    for stat in Stat::ALL {
                        let card = Card::drill(stat, CFG.wild_card_stat_gain);
                        let q = self.quote(base, &card, self.card_number(&card), menu, baseline)?;
                        value += q.value.unwrap_or(0.0) / Stat::ALL.len() as f64;
                        apart += q.stay.unwrap_or(0.0) / Stat::ALL.len() as f64;
                    }
                    value + stay - apart
                } else {
                    stay
                };
                Quote {
                    kind: QuoteKind::WildCard,
                    value: Some(value),
                    stay: Some(stay),
                    outcomes: Vec::new(),
                    plan: baseline.ranking.best.plan,
                    coverage: Coverage::FullMenu,
                    note: None,
                    unpriced: None,
                    daily: together.daily,
                    rehab: together.rehab,
                    cost: f64::NAN,
                }
            }
            // The next hand without commons: a forecast, as Second Wind's.
            Kind::DoubleDown if rules::offered(self.employee, c, self.context) => {
                let price =
                    |card: &Card| self.later_card(base, card, baseline, rules::Dealt::default());
                let value = rules::double_down_value(
                    self.forecast_employee,
                    self.context,
                    1.0,
                    &Price::Given(&price),
                    &self.forecast_memo,
                )?;
                Quote {
                    kind: QuoteKind::SecondWind,
                    value: Some(value),
                    stay: Some(value),
                    outcomes: Vec::new(),
                    plan: 0,
                    coverage: Coverage::FullMenu,
                    note: None,
                    unpriced: None,
                    daily: None,
                    rehab: 0.0,
                    cost: 0.0,
                }
            }
            // Cram less the training it costs, the hand it takes away priced
            // from its day (`lost_card`), plus the room its lower maximum
            // leaves later Second Winds (`cram_room`, the rules' later
            // hands); in a later hand itself (the stay menu), a hand of the
            // rules' pool. Study buddy's coworker gets their point in the
            // projection (`with_peer`); where they aren't on the roster,
            // what the rules give their +1 in their company.
            Kind::Cram | Kind::StudyBuddy => {
                let q = self.priced(base, c, menu, baseline)?;
                let (e, ctx, memo) = (self.forecast_employee, self.context, &*self.forecast_memo);
                let room = || rules::cram_room(e, ctx, 1.0, memo);
                let extra = if c.kind == Kind::Cram && matches!(menu, Menu::Stay | Menu::Lost) {
                    room() - rules::model_only(rules::cram_cost(e, ctx, 1.0, &Price::Model, memo))
                } else if c.kind == Kind::Cram {
                    let price = |card: &Card, dealt: rules::Dealt| {
                        self.lost_card(base, card, baseline, dealt)
                    };
                    room() - rules::cram_cost(e, ctx, 1.0, &Price::Timed(&price), memo)?
                } else if self.peer_of(c).is_some() {
                    0.0
                } else {
                    rules::study_buddy_share(c, self.context)
                };
                match q.value {
                    None => q,
                    Some(value) => Quote {
                        value: Some(value + extra),
                        stay: q.stay.map(|s| s + extra),
                        outcomes: q
                            .outcomes
                            .into_iter()
                            .map(|o| OutcomeQuote {
                                value: o.value + extra,
                                stay: o.stay + extra,
                                ..o
                            })
                            .collect(),
                        ..q
                    },
                }
            }
            _ => self.priced(base, c, menu, baseline)?,
        };
        let q = Rc::new(q);
        self.state.quotes.borrow_mut().insert(key, q.clone());
        Ok(q)
    }

    /// The card's outcomes, each on its best plan of `menu`, or why it isn't
    /// priced.
    fn priced(
        &self,
        base: &Variant,
        c: &Card,
        menu: Menu,
        baseline: &Baseline,
    ) -> Result<Quote, Fail> {
        let quota = self.roster().training_quota;
        let codes: Vec<Code> = match c.kind {
            Kind::RehabAll => self
                .employee
                .traits()
                .iter()
                .filter(|h| h.code.known().is_some_and(|t| t.rule().polarity == Polarity::Negative))
                .map(|h| h.code.clone())
                .collect(),
            Kind::Mentoring => c.code.iter().chain(&c.to).cloned().collect(),
            _ => match &c.codes {
                Some(cs) => cs.to_vec(),
                None => c.code.iter().cloned().collect(),
            },
        };
        let unpriced_at = |code: &Code| match code {
            Code::Unknown(_) => true,
            Code::Known(t) => {
                self.session.unpriced.has(*t)
                    && !(*t == Trait::Trainer && quota > 0.0)
                    && !(*t == Trait::Recruiter && self.session.planned_recruitment)
                    || t.rule().partner && !self.employee.holds(*t)
            }
        };
        // Two new habits with one trait priced and the other left out: the
        // priced trait's Habit, the least the pair is worth.
        if matches!(c.kind, Kind::HabitPair)
            && let [a, b] = &codes[..]
            && let Some((kept, left_out)) = match (unpriced_at(a), unpriced_at(b)) {
                (false, true) => Some((a, b)),
                (true, false) => Some((b, a)),
                _ => None,
            }
            && rules::left_out_of_pair(left_out)
        {
            let card = Card::with_code(Kind::Habit, kept.clone());
            let q = self.quote(base, &card, self.card_number(&card), menu, baseline)?;
            return Ok(Quote { unpriced: Some(left_out.clone()), ..(*q).clone() });
        }
        // The first of the card's codes not priced here.
        let unpriced = codes.iter().find(|c| unpriced_at(c)).cloned();
        let blocked = unpriced.is_some()
            || matches!(c.kind, Kind::Rehab)
                && !c
                    .code
                    .as_ref()
                    .and_then(Code::known)
                    .is_some_and(|t| t.rule().polarity == Polarity::Negative)
            || matches!(c.kind, Kind::Negotiation) && !rules::can_negotiate(self.employee, c.drop)
            || !rules::offered(self.employee, c, self.context);
        if blocked {
            return Ok(Quote {
                kind: QuoteKind::Unpriced,
                value: None,
                stay: None,
                outcomes: Vec::new(),
                plan: 0,
                coverage: Coverage::FullMenu,
                note: None,
                unpriced,
                daily: None,
                rehab: 0.0,
                cost: 0.0,
            });
        }
        let plans: Cow<[usize]> = match menu {
            Menu::Stay | Menu::Lost => Cow::Borrowed(&[]),
            Menu::Short if matches!(c.kind, Kind::HabitPair) => {
                let mut list = vec![0, baseline.ranking.best.plan];
                for code in c.codes.iter().flat_map(|cs| cs.iter()) {
                    let card = Card::with_code(Kind::Habit, code.clone());
                    let q = self.quote(base, &card, self.card_number(&card), menu, baseline)?;
                    if q.outcomes.is_empty() {
                        list.push(q.plan);
                    } else {
                        list.extend(q.outcomes.iter().map(|o| o.plan));
                    }
                }
                let mut seen = HashSet::new();
                Cow::Owned(list.into_iter().filter(|p| seen.insert(*p)).collect())
            }
            Menu::Short => Cow::Borrowed(self.screened(&baseline.ranking)),
            Menu::Full => Cow::Owned((0..self.state.plans.len()).collect()),
        };
        let outs = rules::card_outcomes(self.employee, c, self.context);
        // A Cram's outcomes come with the training it takes gone: their
        // later hands and path are those of the employee it leaves, as are
        // those of a card of the hand it takes away.
        let cram = c.kind == Kind::Cram || menu == Menu::Lost;
        let crammed;
        let (forecast, forecast_memo) = if cram {
            crammed = rules::crammed(self.forecast_employee, &self.forecast_memo);
            (&crammed.0, crammed.1)
        } else {
            (self.forecast_employee, &*self.forecast_memo)
        };
        // The same outcomes taken at the path's end, where the path counts.
        let path = if cram { self.cram_path(base) } else { self.path(base) };
        let paths = self.outcome_paths(path.as_deref(), &outs);
        let ends = path.as_ref().and_then(|path| self.path_ends(path, c, &outs, paths.as_deref()));
        let spreads = self.spreads(path.as_deref(), c, &outs, paths.as_deref());
        let baseline_stay = self.project(base, 0)?;
        let mut outcomes = Vec::with_capacity(outs.len());
        // By day only where a later hand asks for the quote (`later_card`).
        let by_day = menu != Menu::Full;
        let mut daily = vec![0.0; if by_day { baseline_stay.subject.daily.len() } else { 0 }];
        let mut rehab = 0.0;
        // A Study buddy's coworker gets their point in the same projection.
        let peered = |v: Variant| if c.kind == Kind::StudyBuddy { self.with_peer(v, c) } else { v };
        for (i, o) in outs.iter().enumerate() {
            let variant = peered(self.variant(base, o));
            // What the outcome's Luck and traits do to the later hands,
            // their path cards at their quotes where the subject stays.
            let (delta, traits) = (self.luck_delta(o), rules::dealt_traits(c, o));
            // Built only where the later hands are counted and change.
            let stays = if !rules::moves_later_hands(forecast, delta, traits, self.context) {
                None
            } else if cram {
                Some(self.cram_stays(base, baseline)?)
            } else {
                Some(self.stays(base, baseline)?)
            };
            let future = rules::later_hands_value(
                forecast,
                delta,
                traits,
                self.context,
                forecast_memo,
                stays.as_deref(),
            );
            let good = rules::later_traits(c, o);
            if good.is_none() && traits.is_some() {
                let without = rules::later_hands_value(
                    forecast,
                    delta,
                    good,
                    self.context,
                    forecast_memo,
                    stays.as_deref(),
                );
                rehab += o.probability * (future - without);
            }
            let end = match (&path, &ends) {
                (Some(path), Some(ends)) => {
                    Some((path, peered(self.variant(&path.base, &ends[i]))))
                }
                _ => None,
            };
            let stayed = self.project(&variant, 0)?;
            let weigh = |daily: &mut Vec<f64>, gain: &mut dyn Iterator<Item = f64>| {
                for (d, g) in daily.iter_mut().zip(gain) {
                    *d += o.probability * g / self.pp_value;
                }
            };
            let kept = match &end {
                Some((path, end)) => {
                    let now = (&stayed, &baseline_stay);
                    let (kept, worked) = self.along_path_worked(now, (end, 0, 0), path, by_day)?;
                    weigh(&mut daily, &mut worked.into_iter());
                    kept
                }
                None => {
                    let (a, b) = (stayed.worked(), baseline_stay.worked());
                    weigh(&mut daily, &mut a.iter().zip(b.iter()).map(|(a, b)| a - b));
                    stayed.value - baseline.stay
                }
            };
            let (gain, plan, spread, cost) = if matches!(menu, Menu::Stay | Menu::Lost) {
                (kept, 0, spreads[i], 0.0)
            } else {
                let b = self.best(&variant, &plans, None)?;
                let best = &baseline.ranking.best;
                let gain = match &end {
                    Some((path, end)) => self.along_path(
                        (&b.projection, &best.projection),
                        (end, b.plan, best.plan),
                        path,
                    )?,
                    None => b.value - best.value,
                };
                let spread = self.spread_on(path.as_deref(), spreads[i], b.plan, best.plan);
                let own = self.project(base, b.plan)?;
                let on_own = match &end {
                    Some((path, end)) => {
                        self.along_path((&b.projection, &own), (end, b.plan, b.plan), path)?
                    }
                    None => b.value - own.value,
                };
                let own_spread = self.spread_on(path.as_deref(), spreads[i], b.plan, b.plan);
                let cost = (on_own - gain) / self.pp_value + own_spread - spread;
                (gain, b.plan, spread, cost)
            };
            // What the later hands whose Negotiation or Long contract it
            // blocks take in their place beyond the stats the path counts.
            let blocked = match (&end, rules::lowers_expectation(c.kind)) {
                (Some((path, _)), true) => {
                    let before = rules::negotiation_room(self.employee);
                    let after = rules::negotiation_room(&o.next);
                    rules::blocked_value(self.employee, &path.step, path.count, before, after)
                }
                _ => 0.0,
            };
            let value = gain / self.pp_value + future + spread + blocked;
            let stay = kept / self.pp_value + future + spreads[i] + blocked;
            outcomes.push(OutcomeQuote {
                probability: o.probability,
                arg: o.arg.clone(),
                value,
                stay,
                plan,
                cost,
            });
        }
        let mean = |k: fn(&OutcomeQuote) -> f64| {
            outcomes.iter().fold(0.0, |v, o| v + o.probability * k(o))
        };
        let (value, stay) = (mean(|o| o.value), mean(|o| o.stay));
        let cost = mean(|o| o.cost);
        let plan = outcomes.first().map_or(0, |o| o.plan);
        let note = if codes.iter().any(|c| c.is(Trait::Anchor)) {
            Some(QuoteNote::Anchor)
        } else if codes.iter().any(|c| {
            [Trait::Trainer, Trait::Recruiter, Trait::LuckyCharm, Trait::Jinx]
                .iter()
                .any(|&t| c.is(t))
        }) {
            Some(QuoteNote::Assumptions)
        } else if matches!(c.kind, Kind::WildCard) {
            Some(QuoteNote::WildCard)
        } else {
            None
        };
        // A stay quote is never shown: it counts as the short menu's.
        let coverage = match menu {
            Menu::Full => Coverage::FullMenu,
            Menu::Short if matches!(c.kind, Kind::HabitPair) => Coverage::RestrictedPair,
            Menu::Short | Menu::Stay | Menu::Lost => Coverage::ShortMenu,
        };
        Ok(Quote {
            kind: QuoteKind::Outcomes,
            value: Some(value),
            stay: Some(stay),
            outcomes: if outcomes.len() > 1 { outcomes } else { Vec::new() },
            plan,
            coverage,
            note,
            unpriced: None,
            daily: by_day.then(|| daily.into()),
            rehab,
            cost,
        })
    }

    /// `traitShift(code)`: gaining a trait on the short menu, along the
    /// path, with what the trait does to the later hands, a bad one's Rehab
    /// too (`rules::dealt_traits`): a Wild Card's trait alone.
    fn trait_shift(&self, base: &Variant, t: Trait, baseline: &Baseline) -> Result<Shift, Fail> {
        /// One outcome's probability and values.
        struct Weighted {
            probability: f64,
            value: f64,
            stay: f64,
        }
        let key = (self.options, t.id());
        if let Some(s) = self.state.shifts.borrow().get(&key) {
            return Ok(s.clone());
        }
        let habit = Card::with_code(Kind::Habit, Code::Known(t));
        let outs = rules::card_outcomes(self.employee, &habit, self.context);
        let (forecast, forecast_memo) = (self.forecast_employee, &*self.forecast_memo);
        let path = self.path(base);
        let paths = self.outcome_paths(path.as_deref(), &outs);
        let ends =
            path.as_ref().and_then(|path| self.path_ends(path, &habit, &outs, paths.as_deref()));
        let spreads = self.spreads(path.as_deref(), &habit, &outs, paths.as_deref());
        let baseline_stay = self.project(base, 0)?;
        let wild = Card::new(Kind::WildCard);
        let mut weighted = Vec::with_capacity(outs.len());
        for (i, o) in outs.iter().enumerate() {
            let variant = self.variant(base, o);
            let (delta, traits) = (self.luck_delta(o), rules::dealt_traits(&wild, o));
            let stays = if rules::moves_later_hands(forecast, delta, traits, self.context) {
                Some(self.stays(base, baseline)?)
            } else {
                None
            };
            let future = rules::later_hands_value(
                forecast,
                delta,
                traits,
                self.context,
                forecast_memo,
                stays.as_deref(),
            );
            let end = match (&path, &ends) {
                (Some(path), Some(ends)) => Some((path, self.variant(&path.base, &ends[i]))),
                _ => None,
            };
            let stayed = self.project(&variant, 0)?;
            let kept = match &end {
                Some((path, end)) => {
                    self.along_path((&stayed, &baseline_stay), (end, 0, 0), path)?
                }
                None => stayed.value - baseline.stay,
            };
            let screened = self.screened(&baseline.ranking);
            let b = self.best(&variant, screened, None)?;
            let best = &baseline.ranking.best;
            let gain = match &end {
                Some((path, end)) => self.along_path(
                    (&b.projection, &best.projection),
                    (end, b.plan, best.plan),
                    path,
                )?,
                None => b.value - best.value,
            };
            let spread = self.spread_on(path.as_deref(), spreads[i], b.plan, best.plan);
            let (value, stay) = (
                gain / self.pp_value + future + spread,
                kept / self.pp_value + future + spreads[i],
            );
            weighted.push(Weighted { probability: o.probability, value, stay });
        }
        let shift = Shift {
            value: weighted.iter().fold(0.0, |a, x| a + x.probability * x.value),
            stay: weighted.iter().fold(0.0, |a, x| a + x.probability * x.stay),
        };
        self.state.shifts.borrow_mut().insert(key, shift.clone());
        Ok(shift)
    }
}

/// A stay quote `stay` (made by day: `daily`) counted from day `at` of the
/// subject's `days` on, the first `away` of which they don't work: the days
/// from then, and the rest (the training values, what it does to later
/// hands) discounted to the days of work left then. A quote not worked out by day is discounted as a whole. The last
/// working day is as long as the subject works on it; from when they retire
/// on, no hand is dealt and the card is worth nothing, the days a Health
/// kick would add included.
fn counted_from((days, away): (f64, f64), stay: f64, daily: Option<&[f64]>, at: f64) -> f64 {
    if at <= 0.0 {
        return stay;
    }
    if at >= days {
        return 0.0;
    }
    let left = if days <= away { 0.0 } else { (days - at.max(away)) / (days - away) };
    let Some(daily) = daily else { return stay * left };
    let mut whole = 0.0;
    let mut then = 0.0;
    for (day, v) in daily.iter().enumerate() {
        let start = day as f64;
        let end = if days > start { days.min(start + 1.0) } else { start + 1.0 };
        // On the day they return, the work starts then.
        let start = if away < end { start.max(away) } else { start };
        whole += v;
        then += v * ((end - at) / (end - start)).clamp(0.0, 1.0);
    }
    then + (stay - whole) * left
}

// --- Retention ---

/// `retentionSession`: one employee's company over its working life with
/// and without them, its other members' tools handed on.
pub struct Retention {
    roster: Roster,
    baselines: HashMap<usize, Rc<Timed>>,
    projector: CompanyProjector,
}

/// A retention projection: its rows, the company's value by day, and the
/// training values in it by `(employee, day, value)`, the employee by place.
struct Timed {
    projection: Projection,
    daily: Vec<f64>,
    credits: Vec<(usize, usize, f64)>,
}

/// A member's lowest happiness over a retention projection: `{ employee,
/// minHappiness }`, the employee by place in the snapshot.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberHappiness {
    pub employee: usize,
    pub min_happiness: f64,
}

/// A retention price: `{ value, own, with, without }`, the company's rows
/// with the employee and without them. `by_day` is `value` a day at a time:
/// what the company makes each day with them less without them, their own
/// training left out as in `value`. Days after they retire count too.
#[derive(Serialize)]
pub struct Kept {
    pub value: f64,
    pub own: f64,
    pub with: Vec<MemberHappiness>,
    pub without: Vec<MemberHappiness>,
    #[serde(skip)]
    pub by_day: Vec<f64>,
}

impl Retention {
    pub fn new(roster: Roster) -> Retention {
        Retention { roster, baselines: HashMap::new(), projector: CompanyProjector::default() }
    }

    /// `company` with `members` over `end` hours, the tool timelines over
    /// `timeline_end`; spare tools are the free ones and `employee`'s.
    /// `seats_held` as `Call::seats_held`.
    fn project(
        &mut self,
        company: usize,
        end: f64,
        timeline_end: f64,
        employee: usize,
        members: &[MemberTool],
        seats_held: f64,
    ) -> Result<Rc<Timed>, Fail> {
        let roster = &self.roster;
        let held: HashSet<usize> = members.iter().filter_map(|m| m.tool).collect();
        let spares = (0..roster.tools.len())
            .filter(|t| {
                matches!(roster.tools[*t].holder, Holder::Free)
                    || roster.tools[*t].holder == Holder::Employee(employee)
            })
            .filter(|t| !held.contains(t));
        let groups = [CompanyGroup { company, members: members.to_vec() }];
        let lines = roster.handoffs(timeline_end, &groups, spares);
        let members: Vec<LayoutMember> = members
            .iter()
            .zip(lines.into_iter().next().unwrap_or_default())
            .map(|(member, line)| LayoutMember {
                employee: member.employee,
                tool: member.tool,
                line,
            })
            .collect();
        let projected =
            roster.project(&mut self.projector, end, company, &members, None, None, seats_held);
        let projection = projection_of(
            projected,
            members.iter().map(|m| {
                let e = &roster.people[m.employee];
                ProjectedMember {
                    id: e.id,
                    employee: m.employee,
                    subject: false,
                    working_days: working_days(e),
                }
            }),
        );
        let credits = projected
            .credits
            .iter()
            .map(|&(slot, day, v)| (members[slot].employee, day, v))
            .collect();
        Ok(Rc::new(Timed { projection, daily: projected.daily.clone(), credits }))
    }

    /// The hours a projection of `members` covers: until the last of them
    /// retires, at most 47 days (the snapshot's horizon when it sets one),
    /// and the tool timelines' end.
    fn horizon(&self, members: &[MemberTool]) -> (f64, f64) {
        let days = members
            .iter()
            .map(|member| working_days(&self.roster.people[member.employee]).ceil())
            .fold(1.0, f64::max)
            .min(47.0);
        (self.roster.projection_hours.unwrap_or(days * 24.0), days * 24.0)
    }

    /// The members of `company`, each with the tool they hold.
    fn members(&self, company: usize) -> Vec<MemberTool> {
        (0..self.roster.len())
            .filter(|&x| self.roster.company_of[x] == Some(company))
            .map(|x| MemberTool { employee: x, tool: self.roster.equipped[x] })
            .collect()
    }

    /// `price(id)` for an employee whose company is planned.
    pub fn price(&mut self, employee: usize) -> Result<Kept, Fail> {
        if !self.roster.numbers_known {
            return Err(Fail::UnknownNumbers);
        }
        let Some(company) = self.roster.company_of[employee] else {
            return Err(Fail::NotPlanned);
        };
        let members = self.members(company);
        let (end, timeline_end) = self.horizon(&members);
        let baseline = match self.baselines.get(&company) {
            Some(b) => b.clone(),
            None => {
                let b = self.project(company, end, timeline_end, employee, &members, 0.0)?;
                self.baselines.insert(company, b.clone());
                b
            }
        };
        let rest: Vec<MemberTool> =
            members.iter().copied().filter(|m| m.employee != employee).collect();
        // Their seat is taken again: it leaves no lone-only trait working.
        let without = self.project(company, end, timeline_end, employee, &rest, 1.0)?;
        let roster = &self.roster;
        Ok(kept(employee, &baseline, &without, |x| working_days(&roster.people[x])))
    }

    /// `price(id)` as if employee `employee` worked in `company`, another
    /// planned company, with its members and their own tool: that company
    /// with them less without them, their seat there held for them until
    /// they retire. A move's effects (tenure from 0, Creature of Habit) count.
    pub fn moved(&mut self, employee: usize, company: usize) -> Result<Kept, Fail> {
        if !self.roster.numbers_known {
            return Err(Fail::UnknownNumbers);
        }
        let from = self.roster.company_of[employee];
        if from.is_none() || !self.roster.planned.contains(&company) || from == Some(company) {
            return Err(Fail::NotPlanned);
        }
        let rest = self.members(company);
        let mut members = rest.clone();
        members.push(MemberTool { employee, tool: self.roster.equipped[employee] });
        let (end, timeline_end) = self.horizon(&members);
        let with = self.project(company, end, timeline_end, employee, &members, 0.0)?;
        let without = self.project(company, end, timeline_end, employee, &rest, 0.0)?;
        let roster = &self.roster;
        Ok(kept(employee, &with, &without, |x| working_days(&roster.people[x])))
    }
}

/// Employee `employee`'s retention price from their company's projections
/// with them (`baseline`) and without them. `days_of(x)`: employee `x`'s
/// working days.
fn kept(
    employee: usize,
    baseline: &Timed,
    without: &Timed,
    days_of: impl Fn(usize) -> f64,
) -> Kept {
    let mut by_day: Vec<f64> =
        baseline.daily.iter().zip(&without.daily).map(|(a, b)| a - b).collect();
    // A coworker's training counts on the day it comes for all it adds until
    // they retire; by day, it adds that a day at a time from then. So the
    // days before firing them later hold what their coworkers' trainings had
    // added by then, not all of those trainings that came sooner with them.
    let mut spread = |day: usize, v: f64, until: f64| {
        by_day[day] -= v;
        let end = (until.ceil().max(0.0) as usize).clamp(day + 1, by_day.len());
        let share = v / (end - day) as f64;
        for d in &mut by_day[day..end] {
            *d += share;
        }
    };
    for &(x, day, v) in &baseline.credits {
        if x != employee {
            spread(day, v, days_of(x));
        }
    }
    for &(x, day, v) in &without.credits {
        spread(day, -v, days_of(x));
    }
    for &(x, day, v) in &baseline.credits {
        if x == employee {
            by_day[day] -= v;
        }
    }
    let (baseline, without) = (&baseline.projection, &without.projection);
    let row = baseline.rows.iter().find(|r| r.employee == employee);
    let own = row.map_or(0.0, |r| r.value) - row.map_or(0.0, |r| r.training);
    let value = baseline.value - without.value - row.map_or(0.0, |r| r.training);
    let rows = |p: &Projection| -> Vec<MemberHappiness> {
        p.rows
            .iter()
            .map(|r| MemberHappiness { employee: r.employee, min_happiness: r.min_happiness })
            .collect()
    };
    Kept { value, own, with: rows(baseline), without: rows(without), by_day }
}

#[cfg(test)]
mod tests {
    use super::*;

    // A card counted from a later day: the days from then, the last working
    // day as long as it is, and nothing once the subject has retired.
    #[test]
    fn a_card_counts_the_days_from_its_hand() {
        let near = |a: f64, b: f64| assert!((a - b).abs() < 1e-9, "{a} against {b}");
        let daily = [100.0, 50.0];
        near(counted_from((1.5, 0.0), 150.0, Some(&daily), 0.0), 150.0);
        near(counted_from((1.5, 0.0), 150.0, Some(&daily), 0.5), 100.0);
        near(counted_from((1.5, 0.0), 150.0, Some(&daily), 1.25), 25.0);
        near(counted_from((1.5, 0.0), 150.0, Some(&daily), 1.5), 0.0);
        // What isn't made by day is discounted to the days left.
        near(counted_from((1.5, 0.0), 180.0, Some(&daily), 0.5), 100.0 + 30.0 * 2.0 / 3.0);
        near(counted_from((4.0, 0.0), 80.0, None, 1.0), 60.0);
        // The day a Health kick adds: whole for a hand in the working days,
        // nothing for one after them.
        near(counted_from((1.0, 0.0), 120.0, Some(&[0.0, 120.0]), 0.5), 120.0);
        near(counted_from((1.0, 0.0), 120.0, Some(&[0.0, 120.0]), 1.0), 0.0);
        // Back in the middle of day 1 of 4, making 10 then and 20 a day after:
        // a hand before that loses nothing, one at 1.75 half of the 10, and
        // the rest of the quote (25) is spread over the 2.5 days worked.
        let daily = [0.0, 10.0, 20.0, 20.0];
        near(counted_from((4.0, 1.5), 75.0, Some(&daily), 1.0), 75.0);
        near(counted_from((4.0, 1.5), 75.0, Some(&daily), 1.75), 45.0 + 25.0 * 0.9);
        near(counted_from((4.0, 1.5), 75.0, None, 3.0), 30.0);
        // Never back: what the days hold is the coworkers'.
        near(counted_from((2.0, 2.0), 40.0, Some(&[20.0, 20.0]), 0.5), 30.0);
    }

    // A Trainer kept one more day: their coworker (4 working days left)
    // takes both trainings on day 0 with them, one on day 0 and one on day 1
    // without them; a training adds 10 a day for the rest of the coworker's
    // working days, and the Trainer makes 10 a day. Fired after day 0, the
    // coworker still has both trainings, so that day holds the Trainer's 10
    // and the second training's 10 a day sooner: not the 40 its value on the
    // day it comes would count.
    #[test]
    fn a_coworkers_training_counts_a_day_at_a_time() {
        let timed = |daily: Vec<f64>, credits: Vec<(usize, usize, f64)>| Timed {
            projection: Projection {
                value: daily.iter().sum(),
                rows: Vec::new(),
                daily: daily.clone(),
                worked: daily.clone(),
            },
            daily,
            credits,
        };
        let with = timed(vec![90.0, 10.0, 10.0, 10.0], vec![(1, 0, 40.0), (1, 0, 40.0)]);
        let without = timed(vec![40.0, 30.0, 0.0, 0.0], vec![(1, 0, 40.0), (1, 1, 30.0)]);
        let k = kept(0, &with, &without, |_| 4.0);
        assert_eq!(k.by_day, vec![20.0, 10.0, 10.0, 10.0]);
        assert_eq!(k.value, 50.0);
    }

    #[test]
    fn every_good_takes_the_hammer() {
        assert_eq!(tool_type_of("grain"), Some("hammer"));
        // A good the game adds later needs no change here.
        assert_eq!(tool_type_of("gingerbread"), Some("hammer"));
        assert_eq!(tool_type_of(""), None);
    }

    #[test]
    fn tool_codes_read_with_or_without_a_tier() {
        assert_eq!(tool_type_of_code("sickle3"), Some("hammer"));
        assert_eq!(tool_type_of_code("caliper"), Some("hammer"));
        assert_eq!(tool_type_of_code("knife"), None);
        assert_eq!(tool_type_of_code("sickle3a"), None);
        assert_eq!(tool_type_of_code(""), None);
    }
}
