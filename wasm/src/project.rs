//! The planner's projection: what a company's roster earns, hour by hour,
//! over the horizon (`scene_of`, `effects`, `instant`, `trait_hours`,
//! `training_mean`, `profit_on`, `output_on`).
//!
//! Inputs are flat records: an employee (`EmployeeRecord`), a company
//! (`CompanyRecord`) and the members with their tools (`Call`). The records
//! are built once, when the `Snapshot` handle decodes (snapshot.rs); card
//! variants and career states are copies changed in the module. Strings
//! (ids, goods, countries, trait args) are interned: `intern` gives the id,
//! 0 standing for undefined and 1 for ''.
//!
//! Projections run in a workspace kept between calls, so nothing allocates
//! per hour (or, once the workspace has grown, per call). The hot path
//! gives totals only (`Projected`, kept in the workspace); rows for the UI
//! come from `instant` at hour 0.
//!
//! The order of the sums is part of the result: `instant`'s comments give it.

use crate::cfg::CFG;
use crate::hourly::{HourlyEffects, has_hourly, hourly};
use crate::model::{ProductionEvent, Situation};
use crate::rules::{
    OrdinaryPass, PeerRow, peer_production_into, rarity_odds, shown_luck, toolbox_rate,
};
use crate::traits::Trait::{self, *};
use std::cell::RefCell;
use std::collections::HashMap;
use std::ops::Range;
use std::rc::Rc;

/// Thresholds are evaluated exactly at event boundaries; this absorbs float
/// error from converting a fractional tenure into hours and back.
const EPS: f64 = 1e-9;

// --- Interned strings ---

struct Strings {
    id_by_text: HashMap<Rc<str>, u32>,
    /// By id: '' for both undefined (0) and '' (1), then the rest.
    text_by_id: Vec<Rc<str>>,
}

thread_local! {
    static STRINGS: RefCell<Strings> = RefCell::new(Strings {
        id_by_text: HashMap::new(),
        text_by_id: vec!["".into(), "".into()],
    });
    static PLACES: [Rc<str>; 3] = ["abroad".into(), "homeCore".into(), "home".into()];
}

/// A string's id: 1 for '', 2 and up for the rest (0 is undefined).
pub fn intern(s: &str) -> u32 {
    if s.is_empty() {
        return 1;
    }
    STRINGS.with(|t| {
        let mut t = t.borrow_mut();
        if let Some(&id) = t.id_by_text.get(s) {
            return id;
        }
        let text: Rc<str> = s.into();
        let id = t.text_by_id.len() as u32;
        t.text_by_id.push(text.clone());
        t.id_by_text.insert(text, id);
        id
    })
}

/// The string behind an id; None for undefined.
pub fn string(id: u32) -> Option<Rc<str>> {
    if id == 0 {
        return None;
    }
    STRINGS.with(|t| t.borrow().text_by_id.get(id as usize).cloned())
}
pub(crate) fn intern_optional(s: Option<&str>) -> u32 {
    s.map_or(0, intern)
}
/// Whether an interned string is set: neither missing (0) nor '' (1).
pub(crate) fn truthy_string(id: u32) -> bool {
    id > 1
}

// --- Records ---

/// The traits `instant` asks about, and the ones whose timing
/// adds boundaries (`trait_hours`), as bits.
pub mod flag {
    pub const RIVAL: u32 = 1;
    pub const MENTOR: u32 = 1 << 1;
    pub const LUCKY_CHARM: u32 = 1 << 2;
    pub const JINX: u32 = 1 << 3;
    pub const TRAINER: u32 = 1 << 4;
    pub const SALVAGER: u32 = 1 << 5;
    pub const SCAVENGER: u32 = 1 << 6;
    pub const STOCKPILER: u32 = 1 << 7;
    pub const LOYAL: u32 = 1 << 8;
    pub const QUICK_STUDY: u32 = 1 << 9;
    pub const ANCHOR: u32 = 1 << 10;
    /// Whether `effects` has anything to do: a trait it handles itself or
    /// one with an hourly rule it doesn't skip.
    pub const HOURLY: u32 = 1 << 11;
    pub const RECRUITER: u32 = 1 << 12;
    pub const VETERAN: u32 = 1 << 13;
    pub const DIAMOND: u32 = 1 << 14;
    pub const BURNOUT: u32 = 1 << 15;
    pub const HABIT: u32 = 1 << 16;
    /// Late Bloomer, Early Bloomer or Worn Out: effects that step with age.
    pub const AGE: u32 = 1 << 17;
}
use flag::{
    AGE, ANCHOR, BURNOUT, DIAMOND, HABIT, HOURLY, JINX, LOYAL, LUCKY_CHARM, MENTOR, QUICK_STUDY,
    RECRUITER, RIVAL, SALVAGER, SCAVENGER, STOCKPILER, TRAINER, VETERAN,
};

/// Hourly rules `effects` leaves to `instant` (or that only value money).
/// Rival and Mentor are settled together there (`peer_production`).
fn skip_hourly(t: Trait) -> bool {
    matches!(t, Rival | Mentor | Loyal | Stockpiler | Anchor | Climber | LuckyCharm | Jinx)
}

/// A held trait: its id (None for a code the model doesn't know, which the
/// projection ignores), and its arg as an interned id and as text.
#[derive(Clone, Default)]
pub struct TraitRecord {
    pub id: Option<Trait>,
    pub arg: u32,
    pub arg_text: Option<Rc<str>>,
}

impl TraitRecord {
    pub(crate) fn new(id: Option<Trait>, arg: u32) -> TraitRecord {
        TraitRecord { id, arg, arg_text: if truthy_string(arg) { string(arg) } else { None } }
    }
}

/// An employee as the projection reads it. The numbers `validate` requires
/// (age, production, responsibility, wage, tenure, employed days) are NaN
/// when unknown, and no export projects an employee with one: they check
/// first (`check::numbers_known`). The others are typed (see snapshot.rs).
#[derive(Clone, Default)]
pub struct EmployeeRecord {
    pub id: u32,
    pub company: u32,
    pub age: f64,
    /// Days to retirement, when known (else from the age).
    pub retire_in_days: Option<f64>,
    pub production: f64,
    pub trait_production: f64,
    pub responsibility: f64,
    pub luck: f64,
    /// The Luck that training draws on, if not today's.
    pub training_base_luck: Option<f64>,
    pub training_luck: Option<f64>,
    /// Trainings left, when known: none are valued without.
    pub potential_left: Option<f64>,
    pub wage: f64,
    /// Climber's raise; 0 without one.
    pub climber_raise: f64,
    pub employed_days: f64,
    /// Hours since they last moved: infinite if they never did (or it isn't
    /// known).
    pub move_age_hours: f64,
    pub tenure: f64,
    pub female: bool,
    pub nationality: u32,
    /// The game's reported Luck, when it reports it.
    pub observed_luck: Option<f64>,
    /// A day's trainings as the page counts them for the roster it read:
    /// for the rules alone, since the projection shares a Trainer's out
    /// itself (`TrainingShares`).
    pub observed_trainings_per_day: Option<f64>,
    pub traits: Vec<TraitRecord>,
    pub flags: u32,
    /// The Luck they gave each coworker when the game reported them
    /// (`team_luck` of the traits as reported).
    pub reported_team_luck: f64,
    /// The Luck their own traits gave them when the game reported it
    /// (`reported_own_trait_luck`).
    pub reported_own_luck: f64,
    /// Happiness events: delta, hours left.
    pub happiness_events: Vec<ProductionEvent>,
    /// Production events: delta %, hours left.
    pub production_events: Vec<ProductionEvent>,
    /// Hours they are still away on an event, 0 for someone at work. Until
    /// they return they make nothing, find nothing, get no wage and don't
    /// wear their tool. They stay on the roster: their coworkers keep the
    /// effects of their traits, they train, and their events count down.
    pub away_hours: f64,
    /// The days of an absence that give no specialization, taken off once
    /// they are back: the days fully away, counted from today. -1 when they
    /// return today with today's day still to come; 0 for someone at work.
    pub missed_days: f64,
    /// A training's value at each rarity, in `Rarity::ALL` order; without
    /// them, training isn't valued.
    pub training_values: Option<[f64; 5]>,
}

impl EmployeeRecord {
    /// The Luck they give each coworker: +3 with Lucky Charm, -2 with Jinx.
    pub(crate) fn team_luck(&self) -> f64 {
        (if self.flags & LUCKY_CHARM != 0 { 3.0 } else { 0.0 })
            - if self.flags & JINX != 0 { 2.0 } else { 0.0 }
    }

    /// What a tool's bonus is worth to them beside its own points: 40 more
    /// with Handy, 25 less with Improviser, who has those without one.
    pub(crate) fn tool_trait_bonus(&self) -> f64 {
        self.traits.iter().fold(0.0, |v, t| {
            v + match t.id {
                Some(Handy) => 40.0,
                Some(Improviser) => -25.0,
                _ => 0.0,
            }
        })
    }

    /// The Luck their own traits (Gambler, Burnout, Diamond in the Rough on
    /// Luck) gave them when the game reported it: at the hour the projection
    /// starts, as `effects` reads the tenure.
    pub(crate) fn reported_own_trait_luck(&self) -> f64 {
        let mut luck = 0.0;
        for t in &self.traits {
            if let Some(id) = t.id {
                luck += crate::hourly::own_luck(id, t.arg_text.as_deref(), self.tenure + EPS);
            }
        }
        luck
    }

    /// Fills in the flags from the traits.
    pub(crate) fn update_flags(&mut self) {
        let mut f = 0;
        for t in &self.traits {
            let Some(id) = t.id else { continue };
            f |= match id {
                Rival => RIVAL,
                Mentor => MENTOR,
                LuckyCharm => LUCKY_CHARM,
                Jinx => JINX,
                Trainer => TRAINER,
                Salvager => SALVAGER,
                Scavenger => SCAVENGER,
                Stockpiler => STOCKPILER,
                Loyal => LOYAL,
                QuickStudy => QUICK_STUDY,
                Anchor => ANCHOR,
                Recruiter => RECRUITER,
                Veteran => VETERAN,
                DiamondInTheRough => DIAMOND,
                Burnout => BURNOUT,
                CreatureOfHabit => HABIT,
                LateBloomer | EarlyBloomer | WornOut => AGE,
                _ => 0,
            };
            if !skip_hourly(id) && has_hourly(id) {
                f |= HOURLY;
            }
        }
        self.flags = f;
    }
}

/// `workingDays`.
pub fn working_days(e: &EmployeeRecord) -> f64 {
    e.retire_in_days.unwrap_or(CFG.retire_age - e.age).max(0.0)
}

/// The hour a tool with `hours` left runs out in the hands of someone away
/// for `away` more: it wears only while they work.
pub fn runs_out(hours: f64, away: f64) -> f64 {
    if hours > 0.0 { hours + away } else { hours }
}

/// The seats of a company empty now, each hired into today: its capacity
/// less the employees it has. None where a Talks to Machines holder works
/// alone: those seats are kept empty.
fn empty_seats(capacity: f64, employees: usize, lone_machinist: bool) -> usize {
    if lone_machinist {
        return 0;
    }
    (capacity - employees as f64).max(0.0) as usize
}

/// When a company's seats open, in days from now, each hired into then: a
/// seat empty now at 0 (`empty_seats`), each member's when they retire
/// (`members`, their working days left).
pub fn seat_openings(
    capacity: f64,
    members: impl ExactSizeIterator<Item = f64>,
    lone_machinist: bool,
) -> impl Iterator<Item = f64> {
    let empty = empty_seats(capacity, members.len(), lone_machinist);
    (0..empty).map(|_| 0.0).chain(members)
}

/// The team's scouted Recruits. Each Recruiter at work scouts one hand a
/// day for any of the owner's companies, rolled with more Management, and
/// a scout is spent on the Recruit of a seat that opens that day: one
/// empty now on day 0, one whose employee retires on that day. A day's
/// seats beyond its scouts get none, then or later. Values are in money.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Scouting {
    /// Day by day from today, what a scout adds to the Recruit of each
    /// seat that opens that day, most first.
    pub days: Vec<Vec<f64>>,
    /// The Recruiters at work: their id, working days left, and what a
    /// scout adds to the seat their own retirement opens.
    pub recruiters: Vec<(u32, f64, f64)>,
    /// Everyone whose retirement opens a seat, Recruiter or not, as
    /// `recruiters`: a seat is never a scout of its leaver's.
    pub leavers: Vec<(u32, f64, f64)>,
}

impl Scouting {
    /// The table for seats opening at `(day, gain)` (fractional days fall
    /// on the day they are in), the Recruiters `(id, working days, their
    /// own seat's gain)` and everyone whose retirement opens a seat, alike.
    pub fn new(
        openings: impl Iterator<Item = (f64, f64)>,
        recruiters: Vec<(u32, f64, f64)>,
        leavers: Vec<(u32, f64, f64)>,
    ) -> Scouting {
        let mut days: Vec<Vec<f64>> = Vec::new();
        for (at, gain) in
            openings.filter(|(at, gain)| at.is_finite() && *at >= 0.0 && gain.is_finite())
        {
            let day = at as usize;
            if days.len() <= day {
                days.resize_with(day + 1, Vec::new);
            }
            days[day].push(gain.max(0.0));
        }
        for gains in &mut days {
            gains.sort_by(|a, b| b.total_cmp(a));
        }
        Scouting { days, recruiters, leavers }
    }
    /// The Recruiters other than `id` at work on day `day`: still working
    /// once it starts.
    pub fn others_at(&self, day: usize, id: u32) -> usize {
        self.recruiters.iter().filter(|&&(r, days, _)| r != id && days > day as f64).count()
    }
    /// What `count` scouts earn on day `day`: the best `count` seats'.
    pub fn earned(&self, day: usize, count: usize) -> f64 {
        self.days.get(day).map_or(0.0, |gains| gains.iter().take(count).sum())
    }
    /// What Recruiter `id` earns on day `day` as one of those at work then,
    /// an equal share of the day's scouts.
    pub fn share(&self, day: usize, id: u32) -> f64 {
        let count = self.others_at(day, id) + 1;
        self.earned(day, count) / count as f64
    }
    /// Until when the table counts `id` among its Recruiters at work, in
    /// days: 0 when it doesn't.
    pub fn counted_until(&self, id: u32) -> f64 {
        self.recruiters.iter().find(|r| r.0 == id).map_or(0.0, |r| r.1)
    }
    /// What Recruiter `id` adds on day `day` over the other Recruiters and
    /// `ahead` more at work that day: the seat their scouts leave over, if
    /// any. A hand is scouted once, so a Recruiter beyond the day's seats
    /// adds nothing. Their own seat is never theirs, whether they hold
    /// Recruiter now or gain it: it opens as they leave, on the day the
    /// table has it even when they work on past it (a Health kick's days).
    pub fn added(&self, day: usize, id: u32, ahead: usize) -> f64 {
        let Some(seats) = self.days.get(day) else { return 0.0 };
        let skip = self
            .leavers
            .iter()
            .find(|r| r.0 == id && r.1 as usize == day)
            .and_then(|&(_, _, gain)| seats.iter().position(|&g| g == gain));
        let mut left = seats.iter().enumerate().filter(|&(i, _)| Some(i) != skip).map(|(_, g)| *g);
        left.nth(self.others_at(day, id) + ahead).unwrap_or(0.0)
    }
    /// What Recruiter `id` working until day `until` adds over the other
    /// Recruiters from day `from` on, before day `to` (`added`, day by day).
    pub fn recruiter_value(&self, id: u32, from: f64, to: f64, until: f64) -> f64 {
        let first = from.max(0.0).ceil() as usize;
        let end = to.min(until).min(self.days.len() as f64);
        (first..).take_while(|&day| (day as f64) < end).map(|day| self.added(day, id, 0)).sum()
    }
}

/// The wage as reported, plus Climber raises to come.
pub fn wage_at(e: &EmployeeRecord, hour: f64) -> f64 {
    if e.climber_raise == 0.0 {
        return e.wage;
    }
    e.wage
        + e.climber_raise
            * (((e.employed_days + hour / 24.0 + EPS) / 7.0).floor()
                - ((e.employed_days + EPS) / 7.0).floor())
}

/// The Production the wage is paid on: hired and trained, never below 1.
pub fn paid_production(production: f64) -> f64 {
    production.max(1.0)
}

/// A company as the projection reads it. Its margin and tax are NaN when
/// unknown, and no export projects it then (`check::numbers_known`).
#[derive(Clone, Default)]
pub struct CompanyRecord {
    pub id: u32,
    pub product: u32,
    pub product_text: Option<Rc<str>>,
    pub item_type_text: Option<Rc<str>>,
    /// The tool type its good takes, interned.
    pub tool_type: u32,
    pub margin: f64,
    pub disabled: bool,
    pub engine_daily_prod: f64,
    pub bonus: f64,
    pub tax: f64,
    /// The happiness its employee tax takes.
    pub tax_loss: f64,
    pub country: u32,
    pub core_country: u32,
    /// Storage capacity, when known.
    pub storage: Option<f64>,
    pub full: bool,
    /// Re-tooled onto another good (`company.switch`).
    pub switched: bool,
    pub switch_cost: f64,
    /// How many employees it seats (`capacity`).
    pub capacity: f64,
    /// The team's scouted Recruits, when hiring there is valued: its
    /// Recruiters at work earn a share of them (`Scouting::share`).
    pub scouting: Option<Rc<Scouting>>,
}

/// A tool: its type (interned), bonus and hours left.
#[derive(Clone, Copy, Default)]
pub struct Tool {
    pub tool_type: u32,
    pub bonus: f64,
    pub hours: f64,
}

/// A timeline segment: a tool of `tool_type` and `bonus` held from hour
/// `from` until `to`. The timeline ends it, so the tool's hours aren't
/// kept.
#[derive(Clone, Copy)]
pub struct Segment {
    pub tool_type: u32,
    pub bonus: f64,
    pub from: f64,
    pub to: f64,
}

/// `count` entries from `start` of a list kept elsewhere.
#[derive(Clone, Copy, Default)]
pub struct IndexRange {
    pub start: usize,
    pub count: usize,
}
impl IndexRange {
    #[inline]
    pub fn indices(self) -> Range<usize> {
        self.start..self.start + self.count
    }
}

/// Where a member's employee record lives: among the session's employees
/// (`CallProjector::run`'s `snapshot`), or held by the caller.
#[derive(Clone, Copy)]
pub enum Who {
    Snapshot(usize),
    Held(usize),
}

#[derive(Clone, Copy)]
pub struct Member {
    pub who: Who,
    /// `e.specializations[company.product] || 0`.
    pub saved: f64,
    pub tool: Option<Tool>,
    /// Its timeline, a range of `Call::segments`; None when it has none.
    pub line: Option<IndexRange>,
}

/// One projection's inputs: the company, its members with their tools and
/// tool timelines, and the settings it reads.
#[derive(Default)]
pub struct Call {
    /// Hours projected: `s.hours ?? s.days * 24`.
    pub end: f64,
    pub training_quota: f64,
    pub management: f64,
    pub toolbox_value: f64,
    /// How many work at the company in the snapshot.
    pub current_size: f64,
    pub company: CompanyRecord,
    pub members: Vec<Member>,
    pub segments: Vec<Segment>,
    /// Seats counted as taken that no member fills: an employee the call
    /// leaves out, whose seat would be filled again.
    pub seats_held: f64,
}

/// A call's inputs with the snapshot employees it refers to, and those its
/// caller holds.
struct View<'a> {
    call: &'a Call,
    snapshot: &'a [EmployeeRecord],
    held: &'a [HeldMember<'a>],
}
impl View<'_> {
    /// Member `i`'s employee.
    #[inline]
    fn employee(&self, i: usize) -> &EmployeeRecord {
        match self.call.members[i].who {
            Who::Snapshot(k) => &self.snapshot[k],
            Who::Held(k) => self.held[k].employee,
        }
    }
}

// --- One hour: effects and instant ---

/// What an employee's traits see of their coworkers; fixed while
/// the roster is. `better_paid` and `has_tool` are set afresh each hour.
#[derive(Default)]
struct Scene {
    situation: Situation,
    male_coworkers: f64,
}

/// How an employee stands among a roster's other members.
#[derive(Clone, Copy)]
pub struct Standing {
    pub coworkers: f64,
    pub female_coworkers: f64,
    pub same_nationality_coworkers: f64,
    pub other_nationalities: f64,
}

/// The standing of `e` among the roster's `n` employees, `at(k)` the k-th.
fn standing_by<'a>(
    n: usize,
    at: impl Fn(usize) -> &'a EmployeeRecord,
    e: &EmployeeRecord,
) -> Standing {
    let (mut others, mut female, mut same, mut other) = (0.0, 0.0, 0.0, 0.0);
    for k in 0..n {
        let x = at(k);
        if x.id == e.id {
            continue;
        }
        others += 1.0;
        if x.female {
            female += 1.0;
        }
        if x.nationality == e.nationality {
            same += 1.0;
        }
        let nationality = x.nationality;
        if truthy_string(nationality)
            && nationality != e.nationality
            && !(0..k).any(|p| {
                let y = at(p);
                y.id != e.id && y.nationality == nationality
            })
        {
            other += 1.0;
        }
    }
    Standing {
        coworkers: others,
        female_coworkers: female,
        same_nationality_coworkers: same,
        other_nationalities: other,
    }
}

/// The situation `scene_of` builds for an employee among a roster at a
/// company: the training model's context.
pub struct TrainingScene {
    pub standing: Standing,
    /// 0 abroad, 1 homeCore, 2 home (see `place_name`).
    pub place: usize,
    pub home_core: bool,
    pub small_storage: bool,
}

/// The training scene of `e` among `roster` at `company`.
pub fn scene_of(
    company: &CompanyRecord,
    roster: &[&EmployeeRecord],
    e: &EmployeeRecord,
) -> TrainingScene {
    let standing = standing_by(roster.len(), |k| roster[k], e);
    let (place, home_core) = location(company.country, company.core_country, e.nationality);
    TrainingScene { standing, place, home_core, small_storage: small_storage(company) }
}

/// Whether the company's storage holds 2 or less.
fn small_storage(company: &CompanyRecord) -> bool {
    company.storage.is_some_and(|storage| storage <= 2.0)
}

/// `PLACES[i]`: abroad, homeCore, home.
pub fn place_name(i: usize) -> Rc<str> {
    PLACES.with(|p| p[i].clone())
}

/// `locationSituation`: (place 0 abroad / 1 homeCore / 2 home, homeCore).
pub fn location(country: u32, core_country: u32, nationality: u32) -> (usize, bool) {
    let home_core = core_country == nationality;
    let place = if country != nationality {
        0
    } else if home_core {
        1
    } else {
        2
    };
    (place, home_core)
}

fn build_scene(view: &View, roster: &[usize], i: usize, scene: &mut Scene) {
    let co = &view.call.company;
    let counts = standing_by(roster.len(), |k| view.employee(roster[k]), view.employee(i));
    let (place, home_core) = location(co.country, co.core_country, view.employee(i).nationality);
    let s = &mut scene.situation;
    s.coworkers = counts.coworkers;
    s.female_coworkers = counts.female_coworkers;
    s.same_nationality_coworkers = Some(counts.same_nationality_coworkers > 0.0);
    s.other_nationalities = counts.other_nationalities;
    s.place = Some(place_name(place));
    s.home_core = Some(home_core);
    s.item_type = co.item_type_text.clone();
    s.product = co.product_text.clone();
    s.income_tax = co.tax;
    s.small_storage = small_storage(co);
    s.storage_full = co.full;
    scene.male_coworkers = counts.coworkers - counts.female_coworkers;
}

/// One employee's trait effects this hour: physical effects collected, not
/// money. Team effects go to the coworkers in `instant`.
#[derive(Clone, Copy, Default)]
struct RowEffects {
    engine: f64,
    production: f64,
    responsibility: f64,
    luck: f64,
    bonus: f64,
    team_production: f64,
    /// A Comic's boost to coworkers (0: none).
    comic: f64,
    /// Ranges of `HappinessEffects::own` and `team`.
    happiness: IndexRange,
    team_happiness: IndexRange,
}

/// The `x` the hourly rules are handed in `effects`: what they read of the
/// employee and their scene, and where their effects go.
struct EffectCollector<'a> {
    situation: &'a Situation,
    male_coworkers: f64,
    age: f64,
    tenure: f64,
    arg: Option<&'a str>,
    /// Engine output an hour, for Talks to Machines.
    engine_per_hour: f64,
    effects: &'a mut RowEffects,
    happiness: &'a mut Vec<f64>,
    team_happiness: &'a mut Vec<f64>,
    /// Comics don't stack: their team happiness is kept apart.
    comic: bool,
}

impl HourlyEffects for EffectCollector<'_> {
    fn situation(&self) -> &Situation {
        self.situation
    }
    fn held(&self) -> bool {
        true
    }
    fn male_coworkers(&self) -> f64 {
        self.male_coworkers
    }
    // `effects` leaves Loyal and Climber, the rules that read these two, to
    // `instant` (`skip_hourly`): it halves the losses and pays the raises
    // (`wage_at`).
    fn happiness_loss(&self) -> f64 {
        unreachable!()
    }
    fn arg(&self) -> Option<&str> {
        self.arg
    }
    fn age(&self) -> f64 {
        self.age
    }
    fn tenure_days(&self) -> f64 {
        self.tenure
    }
    fn employed_days(&self) -> f64 {
        unreachable!()
    }
    fn production(&mut self, d: f64) -> f64 {
        self.effects.production += d;
        0.0
    }
    fn output_percent(&mut self, p: f64) -> f64 {
        self.effects.bonus += p;
        0.0
    }
    fn happiness(&mut self, h: f64) -> f64 {
        self.happiness.push(h);
        0.0
    }
    fn responsibility(&mut self, d: f64) -> f64 {
        self.effects.responsibility += d;
        0.0
    }
    fn luck(&mut self, d: f64) -> f64 {
        self.effects.luck += d;
        0.0
    }
    fn team_happiness(&mut self, h: f64) -> f64 {
        if self.comic {
            self.effects.comic = h
        } else {
            self.team_happiness.push(h)
        }
        0.0
    }
    fn team_production(&mut self, d: f64) -> f64 {
        self.effects.team_production += d;
        0.0
    }
    fn engine(&mut self) -> f64 {
        self.effects.engine += self.engine_per_hour;
        0.0
    }
}

/// Whether a coworker on the roster is `arg` (a partner trait's employee).
fn partner(view: &View, roster: &[usize], own: u32, arg: u32) -> bool {
    roster.iter().any(|&j| {
        let x = view.employee(j).id;
        x != own && x == arg
    })
}

/// The happiness effects `effects` collected, each member's in its
/// `RowEffects` ranges.
#[derive(Default)]
struct HappinessEffects {
    own: Vec<f64>,
    team: Vec<f64>,
}

/// Member `i`'s effects at `hour`, its happiness effects appended to
/// `happiness`.
fn effects(
    view: &View,
    roster: &[usize],
    i: usize,
    hour: f64,
    held: bool,
    scene: &mut Scene,
    happiness: &mut HappinessEffects,
) -> RowEffects {
    let e = view.employee(i);
    let co = &view.call.company;
    let mut out = RowEffects {
        happiness: IndexRange { start: happiness.own.len(), count: 0 },
        team_happiness: IndexRange { start: happiness.team.len(), count: 0 },
        ..RowEffects::default()
    };
    let moved = e.company != co.id;
    // Tenure is continuous: Veteran, Diamond and Burnout switch at the exact
    // hour, which project adds as a boundary. Age, for Early Bloomer, Late
    // Bloomer and Worn Out, steps at the daily boundaries.
    let tenure = (if moved { 0.0 } else { e.tenure }) + hour / 24.0 + EPS;
    if e.flags & HOURLY == 0 {
        return out;
    }
    // Pay as reported: a move's change to own-trait Production isn't in it.
    let own = wage_at(e, hour) + 1e-9;
    let mut better_paid = 0.0;
    for &j in roster {
        let x = view.employee(j);
        if x.id != e.id && wage_at(x, hour) > own {
            better_paid += 1.0;
        }
    }
    scene.situation.better_paid = better_paid;
    scene.situation.has_tool = held;
    let age = e.age + (hour / 24.0).floor();
    let engine = co.engine_daily_prod / 24.0;
    for t in &e.traits {
        let Some(id) = t.id else { continue };
        if skip_hourly(id) {
            continue;
        }
        if id == CreatureOfHabit {
            if (if moved { hour } else { hour + e.move_age_hours }) < 72.0 - 1e-6 {
                out.bonus -= 30.0;
            }
            continue;
        }
        // A lone-only trait works where the call puts its holder alone. One
        // left alone as coworkers retire doesn't: the seats they free are
        // taken again, as the scouting counts them (`seat_openings`), and
        // so is the seat of someone the call leaves out.
        if matches!(id, TalksToMachines | Loner)
            && scene.situation.coworkers == 0.0
            && co.capacity >= 2.0
            && (view.call.seats_held > 0.0
                || (0..view.call.members.len()).any(|k| view.employee(k).id != e.id))
        {
            continue;
        }
        if !has_hourly(id) || id.rule().partner && !partner(view, roster, e.id, t.arg) {
            continue;
        }
        let mut x = EffectCollector {
            situation: &scene.situation,
            male_coworkers: scene.male_coworkers,
            age,
            tenure,
            arg: t.arg_text.as_deref(),
            engine_per_hour: engine,
            effects: &mut out,
            happiness: &mut happiness.own,
            team_happiness: &mut happiness.team,
            comic: id == Comic,
        };
        hourly(id, &mut x);
    }
    out.happiness.count = happiness.own.len() - out.happiness.start;
    out.team_happiness.count = happiness.team.len() - out.team_happiness.start;
    out
}

/// An `instant` row: a working member's figures at an hour. The planner
/// adds id, company, tool and `parts.company` (`planner::TotalsRow`).
#[derive(Clone, Copy, Default)]
pub struct Row {
    /// The member's index in the call.
    pub member: usize,
    /// Where the tool they work with comes from, if they work with one.
    pub tool: Option<ToolSource>,
    /// The Luck the game shows, and the sum it shows at no less than 1.
    pub luck: f64,
    pub luck_sum: f64,
    /// Whether the roster is the one the game reported (its reported Luck
    /// stands where given).
    pub intact: bool,
    pub learning_luck: f64,
    pub toolboxes: f64,
    pub loot: f64,
    pub training_rate: f64,
    pub trainings_per_day: f64,
    pub production: f64,
    pub responsibility: f64,
    pub happiness: f64,
    pub specialization: f64,
    pub bonus: f64,
    /// The bonus's parts from traits, events, the tool and own-trait
    /// Production.
    pub traits: f64,
    pub events: f64,
    pub tool_bonus: f64,
    pub trait_production: f64,
    pub output: f64,
    pub engine_output: f64,
    pub wage: f64,
    pub profit: f64,
}

/// What `profit_on` needs to price a row on a later day of its stretch.
#[derive(Clone, Copy, Default)]
struct ProfitTerms {
    engine: f64,
    production: f64,
    /// The company's, the traits' and the events' bonus: every bonus that
    /// comes before specialization.
    base_bonus: f64,
    happiness: f64,
    tool_bonus: f64,
    anchor_bonus: f64,
    saved: f64,
    loot: f64,
    /// Specialization gained a day.
    specialization_rate: f64,
    wage: f64,
}

/// A row's output on a later day of the same stretch, where only
/// specialization moves: instant's arithmetic in the same order.
#[inline]
fn output_on(terms: &ProfitTerms, day: f64) -> f64 {
    terms.production / CFG.output_divisor
        * (1.0
            + (terms.base_bonus
                + (terms.saved + day * terms.specialization_rate).min(CFG.specialization_max)
                + terms.happiness
                - 50.0
                + terms.tool_bonus
                + terms.anchor_bonus)
                / 100.0)
            .max(0.0)
}
/// A row's profit on that day.
#[inline]
fn profit_on(terms: &ProfitTerms, day: f64, margin: f64) -> f64 {
    output_on(terms, day) * margin + terms.engine * margin - terms.wage + terms.loot
}

/// Where the tool a member works with comes from.
#[derive(Clone, Copy, PartialEq)]
pub enum ToolSource {
    /// The tool they hold from hour 0.
    Held,
    /// Their timeline's segment at this index.
    Line(usize),
}

/// The tool a member works with at an hour, and where it comes from.
#[derive(Clone, Copy)]
struct ActiveTool {
    source: ToolSource,
    tool_type: u32,
    bonus: f64,
}

/// A member's totals over a projection.
#[derive(Clone, Copy)]
pub struct MemberTotals {
    /// What they add to the company's value.
    pub value: f64,
    /// The part of it training adds.
    pub training: f64,
    /// Their lowest happiness at work (100 if they never work).
    pub min_happiness: f64,
}

impl MemberTotals {
    const NONE: MemberTotals = MemberTotals { value: 0.0, training: 0.0, min_happiness: 100.0 };
}

/// A member of a re-tooled company, as repricing it reads them.
#[derive(Clone, Copy)]
pub struct RetoolMember {
    /// Specialization days saved on the good.
    pub saved: f64,
    /// Specialization days gained a day.
    pub rate: f64,
    /// Specialization days an absence costs them, on every day they work.
    pub missed: f64,
}

/// What repricing a re-tooled company on another good of its class needs
/// (the planner's `Env::value`).
#[derive(Default)]
struct Retooling {
    /// Whether every bonus before specialization stayed above -100%: output
    /// then moves linearly with specialization.
    linear: bool,
    /// By member, in the call's order.
    members: Vec<RetoolMember>,
    days: usize,
    /// Each member's Production / 4 x hours worked on each day, `days`
    /// entries each (a repeated id's in its last member).
    base_output: Vec<f64>,
}

/// `Retooling` as it is kept: most days repeat the day before, so their
/// output is held once for all of them.
pub struct RetoolTerms {
    pub linear: bool,
    members: Box<[(RetoolMember, u32)]>,
    /// `(days, output a day)`, one member's after the other's; each member's
    /// end is with them in `members`.
    spans: Box<[(u32, f64)]>,
}

impl RetoolTerms {
    fn of(r: &Retooling) -> RetoolTerms {
        let mut spans: Vec<(u32, f64)> = Vec::new();
        let members = r.members.iter().enumerate().map(|(i, &m)| {
            let start = spans.len();
            for &output in &r.base_output[i * r.days..(i + 1) * r.days] {
                match spans[start..].last_mut() {
                    Some((days, same)) if same.to_bits() == output.to_bits() => *days += 1,
                    _ => spans.push((1, output)),
                }
            }
            (m, spans.len() as u32)
        });
        RetoolTerms { linear: r.linear, members: members.collect(), spans: spans.into() }
    }

    /// The members in the call's order, each with their `(days, output)`.
    pub fn members(&self) -> impl ExactSizeIterator<Item = (&RetoolMember, &[(u32, f64)])> {
        let mut start = 0;
        self.members.iter().map(move |(m, end)| {
            let spans = &self.spans[start..*end as usize];
            start = *end as usize;
            (m, spans)
        })
    }
}

/// A projection's result, kept in its workspace: the lists are reused
/// between calls.
#[derive(Default)]
pub struct Projected {
    /// The company's value over the hours.
    pub value: f64,
    /// Production points made (output and engine) over the hours, for price
    /// exposure.
    pub production_points: f64,
    /// The value by day (`day_count` days).
    pub daily: Vec<f64>,
    /// The training values in `daily`: `(slot, day, value)`, the member by
    /// place in the call (the last of a repeated id).
    pub credits: Vec<(usize, usize, f64)>,
    /// By member, in the call's order. Members with one id share the last
    /// one's totals.
    pub members: Vec<MemberTotals>,
    retooled: bool,
    retooling: Retooling,
}

impl Projected {
    /// A re-tooled company's terms for repricing; None for one that isn't.
    pub fn retooling(&self) -> Option<RetoolTerms> {
        self.retooled.then(|| RetoolTerms::of(&self.retooling))
    }
}

/// The workspace, kept between calls.
#[derive(Default)]
struct Workspace {
    /// The members working at the hour `instant` last ran for.
    roster: Vec<usize>,
    /// The roster the scenes were built for, while `scenes_valid`.
    scene_roster: Vec<usize>,
    scenes_valid: bool,
    /// By member index.
    scenes: Vec<Scene>,
    /// By roster place: own effects, and the tool worked with if it fits
    /// the company.
    effects: Vec<RowEffects>,
    active_tools: Vec<Option<ActiveTool>>,
    happiness: HappinessEffects,
    /// By roster place: `peer_production_into`'s rows (Production before
    /// coworkers, Rival, Mentor), its scratch and its results.
    peer_rows: Vec<PeerRow>,
    peer_basis: Vec<f64>,
    productions: Vec<f64>,
    /// `instant`'s rows, and what pricing each on a later day needs.
    rows: Vec<Row>,
    profit_terms: Vec<ProfitTerms>,
    /// The hours at which effects are worked out afresh.
    boundaries: Vec<f64>,
    /// By member index: the trainings made so far.
    progress: Vec<f64>,
    /// The last projection's result.
    result: Projected,
}

/// The tool a member holds at `hour`: their timeline's, or the one tool
/// held from hour 0 until it runs out, `away` the hours its holder is away.
fn tool_at(call: &Call, member: &Member, hour: f64, away: f64) -> Option<ActiveTool> {
    match member.line {
        None => member.tool.filter(|t| hour < runs_out(t.hours, away)).map(|t| ActiveTool {
            source: ToolSource::Held,
            tool_type: t.tool_type,
            bonus: t.bonus,
        }),
        Some(line) => call.segments[line.indices()]
            .iter()
            .enumerate()
            .find(|(_, x)| x.from <= hour && hour < x.to)
            .map(|(k, x)| ActiveTool {
                source: ToolSource::Line(k),
                tool_type: x.tool_type,
                bonus: x.bonus,
            }),
    }
}

impl Workspace {
    /// `instant`: every working member's row at `hour`, into `rows` and
    /// `profit_terms`.
    fn instant(&mut self, view: &View, hour: f64) {
        self.roster.clear();
        for i in 0..view.call.members.len() {
            if hour < working_days(view.employee(i)) * 24.0 {
                self.roster.push(i);
            }
        }
        self.score_roster(view, hour);
    }

    fn score_roster(&mut self, view: &View, hour: f64) {
        let call = view.call;
        let co = &call.company;
        if !self.scenes_valid || self.scene_roster != self.roster {
            while self.scenes.len() < call.members.len() {
                self.scenes.push(Scene::default());
            }
            for &i in &self.roster {
                build_scene(view, &self.roster, i, &mut self.scenes[i]);
            }
            self.scene_roster.clone_from(&self.roster);
            self.scenes_valid = true;
        }
        let n = self.roster.len();
        self.effects.clear();
        self.active_tools.clear();
        self.happiness.own.clear();
        self.happiness.team.clear();
        for r in 0..n {
            let i = self.roster[r];
            let held = tool_at(call, &call.members[i], hour, view.employee(i).away_hours);
            let own = effects(
                view,
                &self.roster,
                i,
                hour,
                held.is_some(),
                &mut self.scenes[i],
                &mut self.happiness,
            );
            self.effects.push(own);
            self.active_tools.push(held.filter(|active| active.tool_type == co.tool_type));
        }
        self.peer_rows.clear();
        for r in 0..n {
            let e = view.employee(self.roster[r]);
            self.peer_rows.push(PeerRow {
                production: e.production + self.effects[r].production,
                rival: e.flags & RIVAL != 0,
                mentor: e.flags & MENTOR != 0,
            });
        }
        peer_production_into(&self.peer_rows, &mut self.peer_basis, &mut self.productions);
        let intact = n as f64 == call.current_size
            && self.roster.iter().all(|&i| view.employee(i).company == co.id);
        let day = (hour / 24.0).floor();
        let toolbox_value = call.toolbox_value;
        let quota = call.training_quota;
        self.rows.clear();
        self.profit_terms.clear();
        for r in 0..n {
            let i = self.roster[r];
            let e = view.employee(i);
            let fx = self.effects[r];
            let flags = e.flags;
            // The order of the sums: own effects, the first coworker Comic,
            // then coworkers in roster order.
            let (mut comic, mut coworker_luck) = (None, 0.0);
            // What the coworkers' Lucky Charm and Jinx give now against what
            // they gave when the game reported Luck.
            let mut team_luck_since = 0.0;
            for o in 0..n {
                let x = view.employee(self.roster[o]);
                if x.id == e.id {
                    continue;
                }
                if comic.is_none() && self.effects[o].comic != 0.0 {
                    comic = Some(self.effects[o].comic);
                }
                coworker_luck += x.team_luck();
                team_luck_since += x.team_luck() - x.reported_team_luck;
            }
            let production = self.productions[r];
            // The game's coworker Luck lags roster and trait changes, by a rule
            // snapshots do not reveal. Its reported value stands while the roster
            // is the reported one (from `training_luck` when that alone is given);
            // changed rosters use the model.
            let observed_luck = if intact { e.observed_luck.or(e.training_luck) } else { None };
            // A card's own Luck gain moves the reported total with it. Training
            // leaves that gain out (the page values it with its own forecast),
            // so training Luck never depends on the employee's own Luck. The
            // Luck their own traits give now against when it was reported
            // (one gained or lost, Burnout's or Diamond's over time) moves the
            // total the same way. A Lucky Charm or Jinx a coworker gained or
            // lost since moves both.
            let base_luck = e.training_base_luck.unwrap_or(e.luck);
            let (luck_sum, learning_luck) = match observed_luck {
                Some(observed) => {
                    let own_since = fx.luck - e.reported_own_luck;
                    (
                        observed + e.luck - base_luck + own_since + team_luck_since,
                        observed + team_luck_since,
                    )
                }
                None => (e.luck + fx.luck + coworker_luck, base_luck + fx.luck + coworker_luck),
            };
            let (luck, learning_luck) = (shown_luck(luck_sum), shown_luck(learning_luck));
            let mut toolboxes = if co.full && flags & SALVAGER == 0 {
                0.0
            } else {
                toolbox_rate(luck) * if flags & SCAVENGER != 0 { 2.0 } else { 1.0 }
            };
            let mut loot = toolboxes * toolbox_value;
            // One a day; `share_trainings` adds the Trainers' below.
            let trainings_per_day = 1.0;
            let mut training_rate = quota.min(trainings_per_day);
            let responsibility = (e.responsibility + fx.responsibility).max(1.0);
            // Responsibility adds 3 happiness a point; Loyal halves every loss.
            let loss = if flags & LOYAL != 0 { 0.5 } else { 1.0 };
            let mut felt = 0.0;
            let mut feel = |h: f64| felt += h * if h < 0.0 { loss } else { 1.0 };
            for &h in &self.happiness.own[fx.happiness.indices()] {
                feel(h);
            }
            if let Some(c) = comic {
                feel(c);
            }
            for o in 0..n {
                if view.employee(self.roster[o]).id == e.id {
                    continue;
                }
                for &h in &self.happiness.team[self.effects[o].team_happiness.indices()] {
                    feel(h);
                }
            }
            feel(-co.tax_loss);
            if co.full && flags & STOCKPILER == 0 {
                feel(-10.0);
            }
            for event in &e.happiness_events {
                if hour < event.hours_left {
                    feel(event.delta);
                }
            }
            let mood =
                (50.0 + CFG.responsibility_happiness * responsibility + felt).clamp(0.0, 100.0);
            let saved = call.members[i].saved;
            let rate = if flags & QUICK_STUDY != 0 { 2.0 } else { 1.0 };
            // An absence gives no specialization: the days saved stand until
            // the return, and the days missed are off from then on.
            let away = hour < e.away_hours;
            let (saved, rate) =
                if away { (saved, 0.0) } else { (saved - e.missed_days * rate, rate) };
            let specialization = (saved + day * rate).min(CFG.specialization_max);
            let anchor = if flags & ANCHOR != 0 && mood < 30.0 { -50.0 } else { 0.0 };
            let mut events = 0.0;
            for event in &e.production_events {
                events += if hour < event.hours_left { event.delta } else { 0.0 };
            }
            let active = self.active_tools[r];
            let tool_bonus = active.map_or(0.0, |active| active.bonus);
            let bonus =
                co.bonus + fx.bonus + events + specialization + mood - 50.0 + tool_bonus + anchor;
            // A disabled company's employees don't work, train or get paid there
            // (nor age: they leave only by moving, and then start working).
            // Someone away does no work for no pay, but still trains.
            let off = co.disabled || away;
            let output = if off {
                0.0
            } else {
                production / CFG.output_divisor * (1.0 + bonus / 100.0).max(0.0)
            };
            // Current pay already includes Greedy, Modest and past Climber raises.
            let wage = if off { 0.0 } else { wage_at(e, hour) };
            let engine = if off { 0.0 } else { fx.engine };
            if off {
                toolboxes = 0.0;
                loot = 0.0;
            }
            if co.disabled {
                training_rate = 0.0;
            }
            self.rows.push(Row {
                member: i,
                tool: active.map(|active| active.source),
                luck,
                luck_sum,
                intact,
                learning_luck,
                toolboxes,
                loot,
                training_rate,
                trainings_per_day,
                production,
                responsibility,
                happiness: mood,
                specialization,
                bonus,
                traits: fx.bonus + anchor,
                events,
                tool_bonus,
                trait_production: production - e.production,
                output,
                engine_output: engine,
                wage,
                profit: (output + engine) * co.margin - wage + loot,
            });
            self.profit_terms.push(ProfitTerms {
                engine,
                production: if off { 0.0 } else { production },
                base_bonus: co.bonus + fx.bonus + events,
                happiness: mood,
                tool_bonus,
                anchor_bonus: anchor,
                saved,
                loot,
                specialization_rate: rate,
                wage,
            });
        }
        self.share_trainings(view, false);
    }

    /// Adds the Trainers' trainings to the rows, shared among those with
    /// trainings left: at the start, or (`underway`) after `progress`. The
    /// days until one of them has none left and the shares change, if that
    /// matters to anyone.
    fn share_trainings(&mut self, view: &View, underway: bool) -> Option<f64> {
        let trains = |row: &Row| view.employee(row.member).flags & TRAINER != 0;
        if !self.rows.iter().any(trains) {
            return None;
        }
        let progress = &self.progress;
        let left = |row: &Row| {
            let made = if underway { progress[row.member] } else { 0.0 };
            view.employee(row.member).potential_left.unwrap_or(0.0) - made
        };
        let shares = TrainingShares::of(self.rows.iter().map(|row| (trains(row), left(row) > EPS)));
        let quota = view.call.training_quota;
        let mut change = f64::INFINITY;
        for row in &mut self.rows {
            let left = left(row);
            row.trainings_per_day = shares.a_day(trains(row), left > EPS);
            if view.call.company.disabled {
                continue;
            }
            row.training_rate = quota.min(row.trainings_per_day);
            if left > EPS && row.training_rate > 0.0 {
                change = change.min(left / row.training_rate);
            }
        }
        Some(change).filter(|days| shares.learners > 1.0 && days.is_finite())
    }
}

// --- A Trainer's trainings ---

/// A roster's Trainers and learners. Each Trainer gives the company two
/// trainings a day beyond everyone's one, shared between the coworkers: an
/// even share to each who has trainings left, so whoever finishes leaves
/// more to the others. None to the Trainer.
#[derive(Default)]
struct TrainingShares {
    /// The Trainers with trainings left themselves, and the others.
    learning_trainers: f64,
    other_trainers: f64,
    /// Everyone with trainings left.
    learners: f64,
}
impl TrainingShares {
    /// Of `(is a Trainer, has trainings left)` for everyone on the roster.
    fn of(roster: impl Iterator<Item = (bool, bool)>) -> TrainingShares {
        let mut shares = TrainingShares::default();
        for (trainer, learning) in roster {
            shares.learners += f64::from(learning);
            shares.learning_trainers += f64::from(trainer && learning);
            shares.other_trainers += f64::from(trainer && !learning);
        }
        shares
    }
    /// The trainings a day of one of them. With none left, those they would
    /// have if they got some.
    fn a_day(&self, trainer: bool, learning: bool) -> f64 {
        let sharing = self.learners + f64::from(!learning);
        let learning_trainers = self.learning_trainers - f64::from(trainer && learning);
        let other_trainers = self.other_trainers - f64::from(trainer && !learning);
        // A Trainer who learns is one of `sharing`, and takes none of their own.
        let theirs =
            if learning_trainers > 0.0 { 2.0 * learning_trainers / (sharing - 1.0) } else { 0.0 };
        1.0 + theirs + 2.0 * other_trainers / sharing
    }
}

/// The trainings each of `roster` has made by day `day`, everyone taking
/// what the Trainers' shares and `quota` allow until they have none left or
/// retire.
pub fn trainings_made(roster: &[&EmployeeRecord], quota: f64, day: f64) -> Vec<f64> {
    let mut made = vec![0.0; roster.len()];
    let mut from = 0.0;
    while from < day {
        let works = |i: usize| working_days(roster[i]) > from;
        let trains = |i: usize| roster[i].flags & TRAINER != 0;
        let left: Vec<f64> = roster
            .iter()
            .zip(&made)
            .map(|(e, made)| e.potential_left.unwrap_or(0.0) - made)
            .collect();
        let working = (0..roster.len()).filter(|&i| works(i));
        let shares = TrainingShares::of(working.clone().map(|i| (trains(i), left[i] > EPS)));
        let mut to = day;
        let mut rates = vec![0.0; roster.len()];
        for i in working {
            to = to.min(working_days(roster[i]));
            if left[i] > EPS {
                rates[i] = quota.min(shares.a_day(trains(i), true));
                if rates[i] > 0.0 {
                    to = to.min(from + left[i] / rates[i]);
                }
            }
        }
        for (i, rate) in rates.into_iter().enumerate() {
            made[i] += left[i].max(0.0).min(rate * (to - from));
        }
        from = to;
    }
    made
}

// --- The horizon ---

/// Hours at which an employee's trait conditions or wage change.
fn trait_hours(e: &EmployeeRecord, moved: bool, end: f64, mut push: impl FnMut(f64)) {
    let base = if moved { 0.0 } else { e.tenure };
    let mut tenure_days = |days: f64| push((days - base) * 24.0);
    if e.flags & VETERAN != 0 {
        tenure_days(30.0);
    }
    if e.flags & DIAMOND != 0 {
        for d in [10.0, 20.0, 30.0, 40.0] {
            tenure_days(d);
        }
    }
    if e.flags & BURNOUT != 0 {
        for d in [20.0, 40.0, 60.0] {
            tenure_days(d);
        }
    }
    if e.flags & HABIT != 0 {
        push(if moved { 72.0 } else { 72.0 - e.move_age_hours });
    }
    if e.climber_raise != 0.0 {
        let mut k = (e.employed_days / 7.0).floor() + 1.0;
        while (7.0 * k - e.employed_days) * 24.0 < end {
            push((7.0 * k - e.employed_days) * 24.0);
            k += 1.0;
        }
    }
}

/// A training's expected value at this Luck, from its value at each
/// rarity.
fn training_mean(values: &[f64; 5], luck: f64, management: f64) -> f64 {
    values.iter().zip(rarity_odds(luck, management)).map(|(v, p)| v * p).sum()
}

/// The days a projection over `end` hours reports: at least one, and a
/// part day shorter than `EPS` days at the end counts in the day before.
pub fn day_count(end: f64) -> usize {
    (end / 24.0 - EPS).ceil().max(1.0) as usize
}

/// Adds a boundary unless it is already there. Boundaries are finite: the
/// period's end and hours within it.
fn add_hour(hours: &mut Vec<f64>, h: f64) {
    debug_assert!(h.is_finite());
    if !hours.contains(&h) {
        hours.push(h);
    }
}

impl Workspace {
    /// Projects the call over its hours, into `result`.
    fn project(&mut self, view: &View) {
        let call = view.call;
        let co = &call.company;
        let n = call.members.len();
        let end = call.end;
        let span = end / 24.0;
        // The caller checks that `end` is a finite number of hours from 0.
        let day_count = day_count(end);
        let days = day_count as f64;
        // Effects are worked out afresh only where something other than
        // specialization can change; days in between reuse them (profit_on).
        self.boundaries.clear();
        self.boundaries.push(0.0);
        add_hour(&mut self.boundaries, end);
        for i in 0..n {
            let e = view.employee(i);
            let member = &call.members[i];
            let moved = e.company != co.id;
            let boundaries = &mut self.boundaries;
            let mut within = |h: f64| {
                if h > 0.0 && h < end {
                    add_hour(boundaries, h)
                }
            };
            if let Some(line) = member.line {
                for x in &call.segments[line.indices()] {
                    within(x.from);
                    within(x.to);
                }
            } else if let Some(t) = member.tool {
                within(runs_out(t.hours, e.away_hours));
            }
            within(working_days(e) * 24.0);
            within(e.away_hours);
            for event in &e.happiness_events {
                within(event.hours_left);
            }
            for event in &e.production_events {
                within(event.hours_left);
            }
            trait_hours(e, moved, end, &mut within);
            if e.flags & AGE != 0 {
                let mut d = 1.0;
                while d < days {
                    if ((e.age + d) / 10.0).floor() != ((e.age + d - 1.0) / 10.0).floor() {
                        add_hour(boundaries, d * 24.0);
                    }
                    d += 1.0;
                }
            }
        }
        self.boundaries.sort_by(f64::total_cmp);
        self.result.members.clear();
        self.result.members.resize(n, MemberTotals::NONE);
        self.progress.clear();
        self.progress.resize(n, 0.0);
        self.result.daily.clear();
        self.result.daily.resize(day_count, 0.0);
        self.result.credits.clear();
        // A re-tooled company also keeps what repricing it on another good of
        // its class needs (`Retooling`).
        let switched = co.switched;
        let mut linear = true;
        if switched {
            let retooling = &mut self.result.retooling;
            retooling.days = day_count;
            retooling.base_output.clear();
            retooling.base_output.resize(n * day_count, 0.0);
        }
        // pp: production points made (output + engine) x hours, for price exposure.
        let (mut value, mut pp) = (0.0, 0.0);
        let quota = call.training_quota;
        let management = call.management;
        for b in 0..self.boundaries.len() - 1 {
            let (hour_from, hour_to) = (self.boundaries[b], self.boundaries[b + 1]);
            self.instant(view, hour_from);
            let row_count = self.rows.len();
            let (mut from, until) = (hour_from / 24.0, hour_to / 24.0);
            while quota > 0.0 && from < until {
                // Whoever has no trainings left leaves a Trainer's to the others.
                let change = self.share_trainings(view, true);
                let to = change.map_or(until, |days| until.min(from + days));
                for r in 0..row_count {
                    let row = self.rows[r];
                    let slot = row.member;
                    let e = view.employee(slot);
                    let days_left = working_days(e);
                    let Some(potential_left) = e.potential_left.filter(|&left| left > 0.0) else {
                        continue;
                    };
                    let before = self.progress[slot];
                    let after = potential_left.min(before + row.training_rate * (to - from));
                    let Some(values) = &e.training_values else {
                        self.progress[slot] = after;
                        continue;
                    };
                    if row.training_rate == quota.min(1.0)
                        && Some(row.learning_luck) == e.training_luck.map(shown_luck)
                        && (before - potential_left.min(from * row.training_rate)).abs() < 1e-9
                    {
                        self.progress[slot] = after;
                        continue;
                    }
                    let mean = training_mean(values, row.learning_luck, management);
                    let base_mean = training_mean(
                        values,
                        e.training_luck.map_or(row.learning_luck, shown_luck),
                        management,
                    );
                    let mut credit = |at: f64, amount: f64| {
                        let benefit = amount * (days_left.min(span) - at).max(0.0) / days_left;
                        if benefit == 0.0 {
                            return;
                        }
                        value += benefit;
                        let day = (days - 1.0).min(at.floor()) as usize;
                        self.result.daily[day] += benefit;
                        self.result.credits.push((slot, day, benefit));
                        let totals = &mut self.result.members[slot];
                        totals.value += benefit;
                        totals.training += benefit;
                    };
                    let mut k = (before + 1e-9).floor() + 1.0;
                    while k <= (after + 1e-9).floor() {
                        credit(from + (k - before) / row.training_rate, mean);
                        k += 1.0;
                    }
                    // Numeric Luck drills use the separate future-hand forecast;
                    // this changes only trait and coworker effects. The page
                    // values own potential, so add only the difference from the
                    // observed Luck and one-training-per-day baseline.
                    let base_rate = quota.min(1.0);
                    let mut k = (potential_left.min(from * base_rate) + 1e-9).floor() + 1.0;
                    while k <= (potential_left.min(to * base_rate) + 1e-9).floor() {
                        credit(k / base_rate, -base_mean);
                        k += 1.0;
                    }
                    self.progress[slot] = after;
                }
                from = to;
            }
            let mut h = hour_from;
            let start = (h / 24.0).floor();
            while h < hour_to {
                let day = (h / 24.0).floor();
                let next = hour_to.min((day + 1.0) * 24.0);
                // A part day past the last counts in it (`day_count`).
                let d = (day as usize).min(day_count - 1);
                for r in 0..row_count {
                    let row = &self.rows[r];
                    let terms = &self.profit_terms[r];
                    let slot = row.member;
                    let gain =
                        (if day == start { row.profit } else { profit_on(terms, day, co.margin) })
                            * (next - h);
                    pp += (if day == start {
                        row.output + row.engine_output
                    } else {
                        output_on(terms, day) + terms.engine
                    }) * (next - h);
                    if switched {
                        self.result.retooling.base_output[slot * day_count + d] +=
                            terms.production / CFG.output_divisor * (next - h);
                        if 1.0
                            + (terms.base_bonus + terms.happiness - 50.0
                                + terms.tool_bonus
                                + terms.anchor_bonus)
                                / 100.0
                            < 0.0
                        {
                            linear = false;
                        }
                    }
                    value += gain;
                    self.result.daily[d] += gain;
                    let totals = &mut self.result.members[slot];
                    totals.value += gain;
                    if row.happiness < totals.min_happiness {
                        totals.min_happiness = row.happiness;
                    }
                }
                h = next;
            }
        }
        // Recruiting: on each day projected (a part day included), each
        // Recruiter the table counts at work that day earns its share of the
        // team's scouted Recruits.
        if let Some(scouting) = co.scouting.as_deref().filter(|_| !co.disabled) {
            // On a day the table doesn't count them (a card or a move gave
            // them Recruiter, or a Health kick keeps them on past the day it
            // has them leave), a Recruiter adds the seats the counted ones'
            // scouts leave over, after those of any such Recruiter before
            // them here: `(from, until)`, the days they are such.
            let mut gained: Vec<(f64, f64)> = Vec::new();
            for i in (0..n).filter(|&i| view.employee(i).flags & RECRUITER != 0) {
                let e = view.employee(i);
                let until = working_days(e);
                let days = scouting.days.len().min(day_count);
                let counted = scouting.counted_until(e.id);
                for day in (0..days).take_while(|&day| (day as f64) < until) {
                    let at = day as f64;
                    let share = if at < counted {
                        scouting.share(day, e.id)
                    } else {
                        let ahead = gained.iter().filter(|&&(from, to)| from <= at && at < to);
                        scouting.added(day, e.id, ahead.count())
                    };
                    if share == 0.0 {
                        continue;
                    }
                    value += share;
                    self.result.daily[day] += share;
                    self.result.members[i].value += share;
                }
                if counted < until {
                    gained.push((counted, until));
                }
            }
        }
        // A company re-tooled onto another good pays the switch once, at hour 0.
        let cost = co.switch_cost;
        if cost != 0.0 {
            value -= cost;
            self.result.daily[0] -= cost;
        }

        let result = &mut self.result;
        result.value = value;
        result.production_points = pp;
        result.retooled = switched;
        if switched {
            let retooling = &mut result.retooling;
            retooling.linear = linear;
            retooling.members.clear();
            retooling.members.extend((0..n).map(|i| {
                let e = view.employee(i);
                let rate = if e.flags & QUICK_STUDY != 0 { 2.0 } else { 1.0 };
                RetoolMember { saved: call.members[i].saved, rate, missed: e.missed_days * rate }
            }));
        }
    }
}

// --- Entry points ---

/// A member the caller holds: the employee, `specializations[product] || 0`
/// and the tool held from hour 0, or (`line`) the tools they hold over time.
pub struct HeldMember<'a> {
    pub employee: &'a EmployeeRecord,
    pub saved: f64,
    pub tool: Option<Tool>,
    /// The tools held over time, in hours from `line_start`: a projection
    /// from that hour takes the segments from it on, instead of `tool`.
    pub line: Option<&'a [Segment]>,
    pub line_start: f64,
}

/// An employee's training figures in an `instant` row.
#[derive(Clone, Copy)]
pub struct TrainingRow {
    pub trainings_per_day: f64,
    pub luck: f64,
    pub luck_sum: f64,
    /// Whether the roster is the one the game reported.
    pub intact: bool,
}

/// Projections of one company over employees the caller holds (the career's
/// states), with a workspace of its own: no encoding and no copies.
#[derive(Default)]
pub struct DirectProjector {
    call: Call,
    workspace: Workspace,
}

impl DirectProjector {
    /// Training is off.
    pub fn new(
        company: CompanyRecord,
        management: f64,
        toolbox_value: f64,
        current_size: f64,
    ) -> DirectProjector {
        let call = Call {
            training_quota: 0.0,
            management,
            toolbox_value,
            current_size,
            company,
            ..Call::default()
        };
        DirectProjector { call, ..DirectProjector::default() }
    }
    pub fn company(&self) -> &CompanyRecord {
        &self.call.company
    }
    fn load(&mut self, end: f64, members: &[HeldMember]) {
        self.call.end = end;
        self.call.members.clear();
        self.call.segments.clear();
        for (k, m) in members.iter().enumerate() {
            let segments = &mut self.call.segments;
            let line = m.line.map(|line| {
                let start = segments.len();
                let at = m.line_start;
                // Only the segments within the projection's hours: the
                // projection marks where each one starts.
                for x in line.iter().filter(|x| x.to > at && x.from < at + end) {
                    segments.push(Segment { from: (x.from - at).max(0.0), to: x.to - at, ..*x });
                }
                IndexRange { start, count: segments.len() - start }
            });
            self.call.members.push(Member {
                who: Who::Held(k),
                saved: m.saved,
                tool: if line.is_some() { None } else { m.tool },
                line,
            });
        }
        self.workspace.scenes_valid = false;
    }
    /// The company's value over `end` hours.
    pub fn value(&mut self, end: f64, members: &[HeldMember]) -> f64 {
        self.load(end, members);
        let view = View { call: &self.call, snapshot: &[], held: members };
        self.workspace.project(&view);
        self.workspace.result.value
    }
    /// The first `instant` row at hour 0 of the employee with id `id`.
    pub fn row(&mut self, members: &[HeldMember], id: u32) -> Option<TrainingRow> {
        self.load(24.0, members);
        let view = View { call: &self.call, snapshot: &[], held: members };
        self.workspace.instant(&view, 0.0);
        self.workspace.rows.iter().find(|r| view.employee(r.member).id == id).map(|r| TrainingRow {
            trainings_per_day: r.trainings_per_day,
            luck: r.luck,
            luck_sum: r.luck_sum,
            intact: r.intact,
        })
    }
}

/// Projections of calls the caller builds in `call` (members in a decoded
/// snapshot, `Who::Snapshot`, or held, `Who::Held`, with tool timelines),
/// with a workspace of their own: card pricing and retention (pricing.rs)
/// and the planner.
#[derive(Default)]
pub struct CallProjector {
    pub call: Call,
    workspace: Workspace,
}

impl CallProjector {
    /// The call projected over its hours.
    pub fn run(&mut self, snapshot: &[EmployeeRecord], held: &[HeldMember]) -> &Projected {
        self.workspace.scenes_valid = false;
        let view = View { call: &self.call, snapshot, held };
        self.workspace.project(&view);
        &self.workspace.result
    }
    /// What the last `run` gave.
    pub fn result(&self) -> &Projected {
        &self.workspace.result
    }
    /// The game still applies coworker traits until a retiring employee
    /// leaves the roster, even when they have no more shifts to project.
    pub fn observed_rows(&mut self, snapshot: &[EmployeeRecord]) -> &[Row] {
        self.workspace.scenes_valid = false;
        self.workspace.roster.clear();
        self.workspace.roster.extend(0..self.call.members.len());
        self.workspace.score_roster(&View { call: &self.call, snapshot, held: &[] }, 0.0);
        &self.workspace.rows
    }

    /// `instant` at `hour` over the call: a row per member working then.
    pub fn rows(&mut self, snapshot: &[EmployeeRecord], held: &[HeldMember], hour: f64) -> &[Row] {
        self.workspace.scenes_valid = false;
        self.workspace.instant(&View { call: &self.call, snapshot, held }, hour);
        &self.workspace.rows
    }
}

/// Own-trait Production that depends on the good: Specialist on its good,
/// Craftsman and Laborer by item type.
pub fn good_production_of(traits: &[TraitRecord], product: u32, item_type: u32) -> f64 {
    let situation = Situation {
        product: string(product),
        item_type: string(item_type),
        ..Situation::default()
    };
    // The three rules read only the good, its item type and the arg.
    let mut x = OrdinaryPass {
        situation: &situation,
        production: 0.0,
        arg: None,
        age: 0.0,
        tenure_days: 0.0,
        employed_days: 0.0,
    };
    for t in traits {
        if let Some(id @ (Specialist | Craftsman | Laborer)) = t.id {
            x.arg = t.arg_text.clone();
            hourly(id, &mut x);
        }
    }
    x.production
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interning() {
        assert_eq!(intern(""), 1);
        let a = intern("grain");
        assert!(a > 1);
        assert_eq!(intern("grain"), a);
        assert_eq!(string(a).as_deref(), Some("grain"));
        assert_eq!(string(0), None);
    }

    #[test]
    fn retooling_terms_keep_every_day() {
        let member = |saved| RetoolMember { saved, rate: 1.0, missed: 0.0 };
        let days = [2.0, 2.0, 0.5, 0.0, -0.0, 7.0, 7.0, 7.0, 7.0, 7.0];
        let r = Retooling {
            linear: true,
            members: vec![member(3.0), member(4.0)],
            days: 5,
            base_output: days.to_vec(),
        };
        let kept = RetoolTerms::of(&r);
        let mut each = Vec::new();
        for (m, spans) in kept.members() {
            each.push((m.saved, spans.len()));
            for (i, &(n, output)) in spans.iter().enumerate() {
                assert!(n > 0 && (i == 0 || spans[i - 1].1.to_bits() != output.to_bits()));
            }
        }
        assert_eq!(each, [(3.0, 4), (4.0, 1)], "the second starts a span of their own");
        let all = kept.members().flat_map(|(_, spans)| spans);
        let bits: Vec<u64> =
            all.flat_map(|&(n, output)| vec![output.to_bits(); n as usize]).collect();
        assert_eq!(bits, days.map(f64::to_bits));
    }

    #[test]
    fn part_days() {
        assert_eq!(day_count(0.0), 1);
        assert_eq!(day_count(168.0), 7);
        assert_eq!(day_count(168.0 + 1e-11), 7);
        assert_eq!(day_count(168.5), 8);
    }

    /// A member with no tool, line or saved days.
    fn alone(employee: &EmployeeRecord) -> HeldMember<'_> {
        HeldMember { employee, saved: 0.0, tool: None, line: None, line_start: 0.0 }
    }

    // Seats empty now: the capacity less the employees; none beside a Talks
    // to Machines holder working alone.
    #[test]
    fn seats_empty_now() {
        assert_eq!(empty_seats(3.0, 1, false), 2);
        assert_eq!(empty_seats(3.0, 3, false), 0);
        assert_eq!(empty_seats(3.0, 4, false), 0);
        assert_eq!(empty_seats(3.0, 1, true), 0);
        assert_eq!(empty_seats(f64::NAN, 1, false), 0);
    }

    // A seat opens when it is empty now or when its employee retires.
    #[test]
    fn recruiting_over_the_seats_that_open() {
        let openings =
            |days: &[f64]| seat_openings(4.0, days.iter().copied(), false).collect::<Vec<_>>();
        assert_eq!(openings(&[5.0, 8.0]), [0.0, 0.0, 5.0, 8.0]);
        assert_eq!(openings(&[5.0, 8.0, 9.0, 9.5]), [5.0, 8.0, 9.0, 9.5]);
        let alone = seat_openings(4.0, [5.0].into_iter(), true);
        assert_eq!(alone.collect::<Vec<_>>(), [5.0]);
    }

    // Scouting: one scouted Recruit a day per Recruiter at work, spent on
    // the best seat opening that day; seats beyond the day's scouts get
    // none.
    #[test]
    fn scouts_over_the_seats_that_open() {
        // Two seats today worth 4 and 9, one on day 5.4 worth 3, one on day 7.
        let seats = [(0.0, 4.0), (5.4, 3.0), (0.0, 9.0), (7.0, 2.0)];
        // Recruiter 1 works until day 6, recruiter 2 until day 8.
        let s = Scouting::new(seats.into_iter(), vec![(1, 6.0, 1.0), (2, 8.0, 1.0)], Vec::new());
        assert_eq!(s.days.len(), 8);
        assert_eq!(s.days[0], [9.0, 4.0]);
        assert_eq!(s.earned(0, 1), 9.0);
        assert_eq!(s.earned(0, 3), 13.0);
        assert_eq!(s.others_at(5, 2), 1);
        assert_eq!(s.others_at(6, 2), 0);
        // Day 0: both scouts are spent, a share each; day 5: one seat, two
        // scouts; day 7: recruiter 2 alone.
        assert_eq!(s.share(0, 1), 6.5);
        assert_eq!(s.share(5, 2), 1.5);
        assert_eq!(s.share(7, 2), 2.0);
        // Over the other: recruiter 2 adds day 0's second seat and day 7's;
        // day 5's has a scout without them.
        assert_eq!(s.recruiter_value(2, 0.0, f64::INFINITY, 8.0), 4.0 + 2.0);
        assert_eq!(s.recruiter_value(1, 0.0, 6.0, 6.0), 4.0);
        // A third Recruiter adds nothing: every seat has a scout already.
        assert_eq!(s.recruiter_value(3, 0.0, f64::INFINITY, 9.0), 0.0);
        // From day 0.5, today is over; before day 7, day 7 isn't counted.
        assert_eq!(s.recruiter_value(2, 0.5, 7.0, 8.0), 0.0);
        // A lone Recruiter takes each day's best seat, and retiring on day
        // 7.5 still works day 7.
        let alone = Scouting::new(seats.into_iter(), Vec::new(), Vec::new());
        assert_eq!(alone.recruiter_value(1, 0.0, f64::INFINITY, 7.5), 9.0 + 3.0 + 2.0);
        assert_eq!(alone.recruiter_value(1, 0.0, f64::INFINITY, 7.0), 9.0 + 3.0);
        // A Recruiter's own seat (day 7.5, worth 5) isn't theirs, even when
        // they work on past it: the other seat that day is.
        let own = Scouting::new(
            [(7.5, 5.0), (7.2, 3.0)].into_iter(),
            vec![(1, 7.5, 5.0)],
            vec![(1, 7.5, 5.0)],
        );
        assert_eq!(own.recruiter_value(1, 0.0, f64::INFINITY, 8.5), 3.0);
        assert_eq!(own.recruiter_value(2, 0.0, f64::INFINITY, 8.5), 3.0);
    }

    // One who gains Recruiter has no scout for the seat their own
    // retirement opens either: they leave as it opens.
    #[test]
    fn a_new_recruiter_skips_their_own_seat() {
        let seats = |more: &[(f64, f64)]| {
            let mut all = vec![(7.5, 5.0)];
            all.extend_from_slice(more);
            Scouting::new(all.into_iter(), Vec::new(), vec![(1, 7.5, 5.0)])
        };
        // Retiring on day 7.5, they work day 7 when their seat opens.
        assert_eq!(seats(&[]).recruiter_value(1, 0.0, f64::INFINITY, 7.5), 0.0);
        assert_eq!(seats(&[(7.2, 3.0)]).recruiter_value(1, 0.0, f64::INFINITY, 7.5), 3.0);
        // Someone else gains the seat.
        assert_eq!(seats(&[]).recruiter_value(2, 0.0, f64::INFINITY, 9.0), 5.0);
        // A Health kick keeps them at work past it: still not theirs.
        assert_eq!(seats(&[(7.2, 3.0)]).recruiter_value(1, 0.0, f64::INFINITY, 8.5), 3.0);
        // On a whole day, the seat opens as they stop working.
        let whole = Scouting::new([(7.0, 5.0)].into_iter(), Vec::new(), vec![(1, 7.0, 5.0)]);
        assert_eq!(whole.recruiter_value(1, 0.0, f64::INFINITY, 7.0), 0.0);
        assert_eq!(whole.recruiter_value(1, 0.0, f64::INFINITY, 8.0), 0.0);
    }

    /// Someone at company 7 with `left` trainings left.
    fn trainee(id: u32, trainer: bool, left: f64, retire: f64) -> EmployeeRecord {
        let mut e = EmployeeRecord {
            id,
            company: 7,
            retire_in_days: Some(retire),
            production: 10.0,
            responsibility: 2.0,
            luck: 2.0,
            age: 30.0,
            potential_left: Some(left),
            traits: if trainer {
                vec![TraitRecord::new(Some(Trait::Trainer), 0)]
            } else {
                Vec::new()
            },
            ..EmployeeRecord::default()
        };
        e.update_flags();
        e
    }

    // A Trainer's two extra trainings a day are the company's: an even
    // share to each coworker with trainings left, none to the Trainer.
    #[test]
    fn a_trainers_two_are_shared_by_those_who_train() {
        let company = CompanyRecord { id: 7, ..CompanyRecord::default() };
        // `(is a Trainer, trainings left)` for each; the trainings a day.
        let a_day = |roster: &[(bool, f64)]| -> Vec<f64> {
            let people: Vec<EmployeeRecord> = roster
                .iter()
                .enumerate()
                .map(|(i, &(trainer, left))| trainee(i as u32 + 1, trainer, left, 20.0))
                .collect();
            let held: Vec<HeldMember> = people.iter().map(alone).collect();
            let mut projector =
                DirectProjector::new(company.clone(), 0.0, 0.0, people.len() as f64);
            let row = |e: &EmployeeRecord| projector.row(&held, e.id).unwrap().trainings_per_day;
            people.iter().map(row).collect()
        };
        assert_eq!(a_day(&[(false, 5.0), (false, 5.0)]), [1.0, 1.0]);
        assert_eq!(a_day(&[(true, 0.0), (false, 5.0)]), [1.0, 3.0]);
        assert_eq!(a_day(&[(true, 0.0), (false, 5.0), (false, 2.0)]), [1.0, 2.0, 2.0]);
        // A Trainer who trains takes no share of their own.
        assert_eq!(a_day(&[(true, 5.0), (false, 5.0), (false, 2.0)]), [1.0, 2.0, 2.0]);
        // Two of them: each has the other's, shared with the learner.
        assert_eq!(a_day(&[(true, 5.0), (true, 5.0), (false, 2.0)]), [2.0, 2.0, 3.0]);
        // Someone with none left takes no share. Theirs is what they would
        // get with some.
        assert_eq!(a_day(&[(true, 0.0), (false, 5.0), (false, 0.0)]), [1.0, 3.0, 2.0]);
    }

    // Whoever has no trainings left leaves the Trainer's two to the others,
    // and nobody has them once the Trainer retires.
    #[test]
    fn who_finishes_first_leaves_more_to_the_others() {
        let near = |a: Vec<f64>, b: [f64; 3]| {
            a.iter().zip(b).for_each(|(a, b)| assert!((a - b).abs() < 1e-9, "{a} against {b}"));
        };
        let people = |retire: f64| {
            [
                trainee(1, true, 0.0, retire),
                trainee(2, false, 2.0, 20.0),
                trainee(3, false, 8.0, 20.0),
            ]
        };
        let made = |people: &[EmployeeRecord; 3], quota: f64, day: f64| {
            trainings_made(&people.iter().collect::<Vec<_>>(), quota, day)
        };
        // Two a day each until the first is done on day 1, then three.
        near(made(&people(20.0), 9.0, 1.0), [0.0, 2.0, 2.0]);
        near(made(&people(20.0), 9.0, 2.0), [0.0, 2.0, 5.0]);
        near(made(&people(20.0), 9.0, 9.0), [0.0, 2.0, 8.0]);
        // The Trainer gone on day 1.5: one a day from then on.
        near(made(&people(1.5), 9.0, 2.5), [0.0, 2.0, 4.5]);
        // With energy for one each, nothing extra.
        near(made(&people(20.0), 1.0, 3.0), [0.0, 2.0, 3.0]);
    }

    // Talks to Machines and Loner work only alone. A holder the call puts
    // alone gets them from the start; one whose two coworkers retire on
    // days 5 and 10 doesn't once they have gone, since their seats are
    // taken again. A company of one seat is always alone.
    #[test]
    fn lone_traits_work_only_where_the_call_puts_their_holder_alone() {
        let person = |id: u32, days: f64, t: Option<Trait>| {
            let mut e = EmployeeRecord {
                id,
                company: 7,
                retire_in_days: Some(days),
                production: 10.0,
                responsibility: 2.0,
                luck: 2.0,
                age: 30.0,
                traits: t.map(|t| TraitRecord::new(Some(t), 0)).into_iter().collect(),
                ..EmployeeRecord::default()
            };
            e.update_flags();
            e
        };
        let value_held = |capacity: f64, members: &[EmployeeRecord], seats_held: f64| {
            let company = CompanyRecord {
                id: 7,
                margin: 1.0,
                engine_daily_prod: 100.0,
                capacity,
                ..CompanyRecord::default()
            };
            let held: Vec<HeldMember> = members.iter().map(alone).collect();
            let size = members.len() as f64;
            let mut projector = DirectProjector::new(company, 0.0, 0.0, size);
            projector.call.seats_held = seats_held;
            projector.value(20.0 * 24.0, &held)
        };
        let value = |capacity: f64, members: &[EmployeeRecord]| value_held(capacity, members, 0.0);
        let close = |a: f64, b: f64| assert!((a - b).abs() < 1e-6 * b.abs().max(1.0), "{a} {b}");
        for t in [Trait::TalksToMachines, Trait::Loner] {
            let team = |t: Option<Trait>| {
                [person(1, 30.0, t), person(2, 5.0, None), person(3, 10.0, None)]
            };
            close(value(3.0, &team(Some(t))), value(3.0, &team(None)));
            let alone = value(3.0, &[person(1, 30.0, Some(t))]);
            assert!(alone > value(3.0, &[person(1, 30.0, None)]) + 1.0, "{}", t as usize);
            close(value(1.0, &[person(1, 30.0, Some(t))]), alone);
            // A seat the call holds for someone it leaves out is taken too.
            close(
                value_held(3.0, &[person(1, 30.0, Some(t))], 1.0),
                value(3.0, &[person(1, 30.0, None)]),
            );
        }
        // Talks to Machines alone adds the engine's output again, every day.
        close(
            value(3.0, &[person(1, 30.0, Some(Trait::TalksToMachines))]),
            value(3.0, &[person(1, 30.0, None)]) + 20.0 * 100.0,
        );
    }

    // A Recruiter the table doesn't count (a card gave them the trait)
    // adds the seats the table's Recruiters leave over, as
    // `recruiter_value` counts them: a hand is scouted once, so on a day
    // with fewer seats than scouts they add nothing. One it counts keeps
    // its share.
    #[test]
    fn a_gained_recruiter_adds_only_the_seats_left_over() {
        // Day 1: one seat worth 6; day 3: three, worth 5, 4 and 2. Two
        // Recruiters elsewhere work all along.
        let seats = [(1.0, 6.0), (3.0, 5.0), (3.5, 4.0), (3.2, 2.0)];
        let table = Scouting::new(seats.into_iter(), vec![(10, 9.0, 0.0), (11, 9.0, 0.0)], vec![]);
        let table = Rc::new(table);
        let company = CompanyRecord { scouting: Some(table.clone()), ..CompanyRecord::default() };
        let person = |id: u32, recruiter: bool| {
            let mut e = EmployeeRecord {
                id,
                retire_in_days: Some(8.0),
                production: 10.0,
                responsibility: 2.0,
                luck: 2.0,
                age: 30.0,
                traits: if recruiter {
                    vec![TraitRecord::new(Some(Trait::Recruiter), 0)]
                } else {
                    Vec::new()
                },
                ..EmployeeRecord::default()
            };
            e.update_flags();
            e
        };
        let value = |members: &[EmployeeRecord]| {
            let held: Vec<HeldMember> = members.iter().map(alone).collect();
            DirectProjector::new(company.clone(), 0.0, 0.0, 2.0).value(9.0 * 24.0, &held)
        };
        let near = |a: f64, b: f64| assert!((a - b).abs() < 1e-9, "{a} against {b}");
        let plain = value(&[person(1, false), person(2, false)]);
        // Day 1's seat has a scout already; day 3's third seat is theirs.
        let gained = value(&[person(1, true), person(2, false)]) - plain;
        near(gained, 2.0);
        near(gained, table.recruiter_value(1, 0.0, f64::INFINITY, 8.0));
        // A second one gains nothing: every seat has a scout.
        near(value(&[person(1, true), person(2, true)]) - plain, 2.0);
        // One the table counts earns its share: half of day 1's seat and
        // of day 3's best two.
        near(value(&[person(10, true), person(2, false)]) - plain, 3.0 + 4.5);
        // Kept on past the day the table has them leave (a Health kick),
        // they scout only what is left over then, never their own seat.
        let own = [(2.0, 7.0), (5.0, 4.0), (5.0, 3.0)];
        let table = Scouting::new(
            own.into_iter(),
            vec![(10, 5.0, 4.0), (11, 9.0, 0.0)],
            vec![(10, 5.0, 4.0)],
        );
        let company = CompanyRecord { scouting: Some(Rc::new(table)), ..CompanyRecord::default() };
        let value = |recruiter: bool, retire: f64| {
            let mut e = person(10, recruiter);
            e.retire_in_days = Some(retire);
            DirectProjector::new(company.clone(), 0.0, 0.0, 1.0).value(9.0 * 24.0, &[alone(&e)])
        };
        // Day 2: half the seat with the other Recruiter. Day 5, a Health
        // kick's: their own seat (4) isn't theirs and the other scouts the
        // seat worth 3, so it adds nothing.
        near(value(true, 5.0) - value(false, 5.0), 3.5);
        near(value(true, 6.0) - value(false, 6.0), 3.5);
    }

    #[test]
    fn boundaries_once() {
        let mut h = vec![0.0];
        add_hour(&mut h, 24.0);
        add_hour(&mut h, 24.0);
        add_hour(&mut h, -0.0);
        assert_eq!(h, vec![0.0, 24.0]);
    }
}
