//! The career simulation: `EmployeeCareer.batch` (the paired-career
//! engine) and `EmployeePlanner.careerOptions` (its rules), in one place so
//! no step crosses back to JS.
//!
//! Every card in the live hand, plus taking nothing, is one arm; each
//! sampled career runs every arm on the same random numbers. The subject's
//! company is projected a step at a time (project.rs, `DirectProjector`),
//! and card outcomes, pools and odds come from the rules (rules.rs).
//!
//! Recruiting is counted here, not by the steps' projections: a projection
//! counts a seat that is open when it starts, so a seat empty now, or a
//! coworker's who has retired, would count again in every step. The career
//! counts each seat on the day it opens (`Model::recruiting`) and prices
//! Recruiter by the seats still to open (`Model::recruiter_value`), by the
//! rule the projection and the keep step use.
//!
//! Career states are records: the projection's `EmployeeRecord` and the
//! rules' `RulesEmployee` side by side, shifted (`shifted`) and changed by
//! card outcomes (`after`). What one state works out once is kept on it;
//! what states with one signature (`State::signature`) share is kept for
//! the states used most recently (`STATES_KEPT`), and states with equal
//! card pools share one. All of it is pure, so caching changes only the
//! counters, and a `Model` keeps its caches across batches.

use crate::cache::Recent;
use crate::cards::Stat;
use crate::cfg::{CFG, Rarity};
use crate::check;
use crate::model::{Card, Code, Context, Energy, Kind, ProductionEvent, RulesEmployee, Situation};
use crate::planner::{Env, Plan};
use crate::project::{
    self, CompanyRecord, DirectProjector, EmployeeRecord, HeldMember, Scouting, Segment,
    TimedEvent, Tool, TrainingRow, TraitRecord, flag::RECRUITER, runs_out,
};
use crate::rules::{self, FieldChange, Memo, Outcome, OutcomeTrait, Pool, Price};
use crate::snapshot::Snapshot;
use crate::traits::Trait;
use serde::{Deserialize, Serialize};
use std::cell::{Cell, OnceCell};
use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};
use std::rc::{Rc, Weak};

pub const VERSION: f64 = 8.0;
/// A new hand from Reroll costs no potential; this caps a run of them.
pub const MAX_REROLLS: u32 = 8;
/// The tolerance on times in days: a time this near a whole day is on it.
const EPSILON: f64 = 1e-9;
/// The least share of the working days left a coworker's retirement or
/// return or a tool running out must leave to cut `lasting`'s stretches:
/// one later changes a card's value little, and each stretch costs a
/// projection per outcome.
const CHANGE_SHARE: f64 = 0.2;
/// Signatures whose shared values are kept (`cache::Recent`): with the
/// pools they hold, about 40 MB at most over 6,144 careers, and a
/// thousand careers of one subject fit without working anything out twice.
const STATES_KEPT: usize = 100_000;
/// Elapsed times whose shifted coworkers are kept: a few per day of a
/// working life. Shifting them again is cheap.
const PEERS_KEPT: usize = 2_000;

// --- Random numbers ---

/// One round of the integer hash behind `random_from_int32s`.
#[inline]
fn mix(x: i32, n: i32) -> i32 {
    let x = (x ^ n).wrapping_mul(0x45d9f3b);
    x ^ (x as u32 >> 16) as i32
}
/// `random(seed, pair, step, purpose)` on int32s.
#[inline]
pub fn random_from_int32s(seed: i32, pair: i32, step: i32, purpose: i32) -> f64 {
    let x = mix(mix(mix(seed, pair), step), purpose).wrapping_mul(0x45d9f3b);
    let x = x ^ (x as u32 >> 16) as i32;
    (x as u32) as f64 / 4294967296.0
}
/// `x` rounded when it is within `EPSILON` of a whole number.
fn snap(x: f64) -> f64 {
    if (x - x.round()).abs() < EPSILON { x.round() } else { x }
}

// --- Hashing ---

/// A hasher that passes a `u64` key through: the keys are hashes already.
#[derive(Default)]
struct IdentityHasher {
    hash: u64,
}
impl Hasher for IdentityHasher {
    fn finish(&self) -> u64 {
        self.hash
    }
    fn write(&mut self, _: &[u8]) {
        unreachable!()
    }
    fn write_u64(&mut self, n: u64) {
        self.hash = n;
    }
}
/// A map keyed by a hash made already (a state's signature).
type ByHash = BuildHasherDefault<IdentityHasher>;

/// murmur3's 64-bit finalizer (`fmix64`).
#[inline]
fn murmur_finalize(mut x: u64) -> u64 {
    x ^= x >> 33;
    x = x.wrapping_mul(0xff51_afd7_ed55_8ccd);
    x ^= x >> 33;
    x = x.wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    x ^ x >> 33
}

/// A 64-bit structural hash of a state's fields, in order. Two different
/// states share one with odds of about n² / 2^65 for n states: under 1e-8
/// for the million a long session might see.
struct KeyHasher {
    hash: u64,
}
impl KeyHasher {
    fn new() -> KeyHasher {
        KeyHasher { hash: 0xcbf2_9ce4_8422_2325 }
    }
    /// Each word through the murmur3 finalizer first: float bits differ in
    /// few, structured places, which a plain xor-multiply lets collide.
    #[inline]
    fn write_word(&mut self, x: u64) {
        self.hash = (self.hash.rotate_left(29) ^ murmur_finalize(x ^ self.hash))
            .wrapping_mul(0x9e37_79b9_7f4a_7c15);
    }
    #[inline]
    fn write_number(&mut self, x: f64) {
        self.write_word(x.to_bits());
    }
    #[inline]
    fn write_option(&mut self, x: Option<f64>) {
        match x {
            None => self.write_word(0),
            Some(x) => {
                self.write_word(1);
                self.write_number(x);
            }
        }
    }
    fn write_string(&mut self, s: &str) {
        self.write_word(s.len() as u64);
        for b in s.bytes() {
            self.write_word(b as u64);
        }
    }
    fn write_code(&mut self, code: &Code) {
        match code {
            Code::Known(t) => self.write_word(1 + *t as u64),
            Code::Unknown(s) => {
                self.write_word(0);
                self.write_string(s);
            }
        }
    }
    fn write_optional_code(&mut self, code: Option<&Code>) {
        match code {
            None => self.write_word(u64::MAX),
            Some(code) => self.write_code(code),
        }
    }
    /// Every field of a card.
    fn write_card(&mut self, card: &Card) {
        self.write_word(card.kind as u64);
        self.write_word(card.stat.map_or(0, |s| 1 + s as u64));
        self.write_number(card.delta);
        self.write_number(card.drop);
        self.write_number(card.gain);
        self.write_optional_code(card.code.as_ref());
        match &card.codes {
            None => self.write_word(u64::MAX),
            Some(codes) => {
                self.write_word(codes.len() as u64);
                for code in codes.iter() {
                    self.write_code(code);
                }
            }
        }
        self.write_optional_code(card.to.as_ref());
        match &card.arg {
            None => self.write_word(u64::MAX),
            Some(arg) => self.write_string(arg),
        }
        if let Some(into) = card.into {
            self.write_word(1 + into as u64);
        }
        if let Some(coworker) = &card.coworker {
            self.write_string(coworker);
        }
    }
}

/// A card's structural hash: what its value is kept under in a state.
fn card_key(card: &Card) -> u64 {
    let mut hasher = KeyHasher::new();
    hasher.write_card(card);
    hasher.hash
}

/// A card with its `card_key`.
#[derive(Clone)]
struct KeyedCard {
    card: Card,
    key: u64,
}
impl KeyedCard {
    fn new(card: Card) -> KeyedCard {
        let key = card_key(&card);
        KeyedCard { card, key }
    }
}

/// What a pool card's values are kept under: its own key, and for a Habit
/// pair each habit's (`Model::estimate` counts the pair as the two alone).
struct CardKeys {
    key: u64,
    habits: Vec<KeyedCard>,
}
impl CardKeys {
    fn of(card: &Card) -> CardKeys {
        let habits = if card.kind == Kind::HabitPair {
            card.codes
                .iter()
                .flat_map(|codes| codes.iter())
                .map(|code| KeyedCard::new(Card::with_code(Kind::Habit, code.clone())))
                .collect()
        } else {
            Vec::new()
        };
        CardKeys { key: card_key(card), habits }
    }
}

/// A card pool with its cards' keys, worked out once per distinct pool.
struct KeyedPool {
    cards: Pool,
    /// By rarity and place, as `cards`.
    keys: [Vec<CardKeys>; 5],
    /// By rarity: the places of each group a hand deals as one card
    /// (`rules::hand_group`), in first-seen order.
    groups: [Vec<Vec<usize>>; 5],
}
impl KeyedPool {
    fn new(cards: Pool) -> KeyedPool {
        let keys =
            std::array::from_fn(|r| cards.0[r].iter().map(|x| CardKeys::of(&x.card)).collect());
        let groups = std::array::from_fn(|r| {
            let mut seen: Vec<u32> = Vec::new();
            let mut groups: Vec<Vec<usize>> = Vec::new();
            for (i, x) in cards.0[r].iter().enumerate() {
                let key = rules::hand_group(&x.card);
                match seen.iter().position(|&k| k == key) {
                    Some(g) => groups[g].push(i),
                    None => {
                        seen.push(key);
                        groups.push(vec![i]);
                    }
                }
            }
            groups
        });
        KeyedPool { cards, keys, groups }
    }
}

/// A quick hash of a pool (each card's kind, stat, numbers, code and
/// value), to find an equal pool to share: equality is checked after.
fn pool_key(pool: &Pool) -> u64 {
    let mut hash: u64 = 0;
    let mut add = |x: u64| hash = (hash.rotate_left(5) ^ x).wrapping_mul(0x517c_c1b7_2722_0a95);
    for cards in &pool.0 {
        add(cards.len() as u64);
        for pooled in cards {
            let card = &pooled.card;
            let code = match &card.code {
                Some(Code::Known(t)) => 1 + *t as u64,
                Some(Code::Unknown(_)) => 0xffff,
                None => 0,
            };
            add(card.kind as u64 | card.stat.map_or(0, |s| 1 + s as u64) << 8 | code << 16);
            add(card.delta.to_bits()
                ^ card.drop.to_bits().rotate_left(21)
                ^ card.gain.to_bits().rotate_left(42));
            add(pooled.value.to_bits());
        }
    }
    hash
}

// --- Career states ---

/// A career state: the employee as the projection reads it (`record`) and
/// as the rules read it (`employee`, before `model` adds wageExpectation),
/// the saved specialization on the company's good (from 0 without any;
/// none if the company makes nothing), the days elapsed and what Study
/// buddy has given coworkers. The cells keep what is worked out once per
/// state.
#[derive(Clone)]
struct State {
    record: EmployeeRecord,
    employee: RulesEmployee,
    specialization: Option<f64>,
    elapsed: f64,
    /// Study buddy's points to coworkers, in the order given: the
    /// coworker's id (interned), the stat and the points.
    peer_gains: Rc<[(u32, Stat, f64)]>,
    /// `signature()`, once made.
    cached_signature: Cell<Option<u64>>,
    /// `Model::model` of this state.
    model: OnceCell<Rc<RulesEmployee>>,
    /// `Model::context` of this state.
    context: OnceCell<Rc<Context>>,
}

impl State {
    /// The state with the next hand boosted (Double down) or not.
    fn boosted(&self, boost: bool) -> State {
        let mut next = self.clone();
        next.employee.training_boost = boost;
        next.cached_signature = Cell::new(None);
        next.model = OnceCell::new();
        next
    }
    fn new(
        record: EmployeeRecord,
        employee: RulesEmployee,
        specialization: Option<f64>,
        elapsed: f64,
    ) -> State {
        State {
            record,
            employee,
            specialization,
            elapsed,
            peer_gains: Rc::new([]),
            cached_signature: Cell::new(None),
            model: OnceCell::new(),
            context: OnceCell::new(),
        }
    }
    /// What tells states apart: the days elapsed, the saved specialization
    /// (which hangs on when Quick Study came) and everything a card can
    /// change (production, responsibility, Luck, traits, wage, negotiation
    /// expectation, Climber raise, trait Production, potential max), hashed
    /// (`KeyHasher`). The rest of the record follows from the subject and
    /// the days elapsed. Potential left is left out, an approximation: it
    /// reaches a day's projection only through training values, once it runs
    /// out within the day. With it, the capture careers came out bit for bit
    /// the same for 4-11% more projections. Only whether a training is left
    /// after this one counts, as Cram and Double down are dealt only then.
    /// What a decision reads besides (Cram's cost, a Second Wind's added
    /// hands) takes the exact count: only states a hand is dealt in work it
    /// out (`draw`), never the state before the draw at the same signature.
    fn signature(&self) -> u64 {
        if let Some(signature) = self.cached_signature.get() {
            return signature;
        }
        let employee = &self.employee;
        let mut hasher = KeyHasher::new();
        hasher.write_number(self.elapsed);
        hasher.write_option(self.specialization);
        hasher.write_number(employee.production);
        hasher.write_number(employee.responsibility);
        hasher.write_number(employee.luck);
        let traits = employee.traits();
        hasher.write_word(traits.len() as u64);
        for held in traits {
            hasher.write_code(&held.code);
            match &held.arg {
                None => hasher.write_word(0),
                Some(arg) => {
                    hasher.write_word(1);
                    hasher.write_string(arg);
                }
            }
        }
        hasher.write_option(employee.wage);
        hasher.write_option(employee.negotiation_expectation);
        hasher.write_option(employee.climber_raise);
        hasher.write_number(employee.trait_production);
        hasher.write_option(employee.potential_max);
        if employee.training_boost {
            hasher.write_word(1);
        }
        if employee.potential_left >= CFG.cards.cram_potential_cost {
            hasher.write_word(2);
        }
        if employee.health_kick_years != 0.0 {
            hasher.write_number(employee.health_kick_years);
        }
        for (id, points) in employee.study_buddy_given.iter() {
            hasher.write_string(id);
            hasher.write_number(*points);
        }
        for &(id, stat, points) in self.peer_gains.iter() {
            hasher.write_word(id as u64);
            hasher.write_word(stat as u64);
            hasher.write_number(points);
        }
        hasher.write_option(employee.retire_in_days);
        self.cached_signature.set(Some(hasher.hash));
        hasher.hash
    }
    /// The state after a training: one potential fewer, the rest the same.
    /// Only a state with potential left trains.
    fn trained(&self) -> State {
        let left = self.record.potential_left.map(|left| left - 1.0);
        let mut record = self.record.clone();
        record.potential_left = left;
        let mut employee = self.employee.clone();
        if let Some(left) = left {
            employee.potential_left = left;
        }
        let more = |e: &RulesEmployee| e.potential_left >= CFG.cards.cram_potential_cost;
        let signature = if more(&employee) == more(&self.employee) {
            self.cached_signature.clone()
        } else {
            Cell::new(None)
        };
        State {
            record,
            employee,
            specialization: self.specialization,
            elapsed: self.elapsed,
            peer_gains: self.peer_gains.clone(),
            cached_signature: signature,
            model: OnceCell::new(),
            context: self.context.clone(),
        }
    }
}

fn has_trait(record: &EmployeeRecord, wanted: Trait) -> bool {
    record.traits.iter().any(|x| x.id == Some(wanted))
}

/// The whole days begun from `from` to `to`, counted from the career's
/// start. Specialization comes a whole point a day, as in the game and the
/// projection's days: a part of a day adds none.
fn days_begun(from: f64, to: f64) -> f64 {
    (to + EPSILON).floor() - (from + EPSILON).floor()
}

/// `shifted(e, days)` on the projection's record: older, nearer retirement,
/// the wage with Climber raises, events and an absence counted down, and
/// specialization on the good by the whole days begun on the way
/// (`days_begun`). An absence gives none: the days begun while away come
/// off the days it misses, and the rest of them once, when it ends. Returns
/// the saved specialization after.
fn shift_record(
    record: &mut EmployeeRecord,
    specialization: Option<f64>,
    days: f64,
    begun: f64,
) -> Option<f64> {
    let retire = (project::working_days(record) - days).max(0.0);
    let wage = project::wage_at(record, days * 24.0);
    record.age += days;
    record.retire_in_days = Some(retire);
    record.tenure += days;
    record.employed_days += days;
    record.move_age_hours += days * 24.0;
    record.wage = wage;
    let hours = days * 24.0;
    record.away_hours = (record.away_hours - hours).max(0.0);
    record.happiness_events.retain_mut(|x| {
        x.hours_left -= hours;
        x.hours_left > 0.0
    });
    record.production_events.retain_mut(|x| {
        x.hours_left -= hours;
        x.hours_left > 0.0
    });
    let gained = if record.away_hours > 0.0 {
        record.missed_days -= begun;
        0.0
    } else {
        begun - std::mem::take(&mut record.missed_days)
    };
    specialization.map(|n| {
        (n + gained * if has_trait(record, Trait::QuickStudy) { 2.0 } else { 1.0 }).min(20.0)
    })
}

/// `shifted` on a career state (its rules record too), from day `from` to
/// day `to`.
fn shifted(state: &State, from: f64, to: f64) -> State {
    let days = to - from;
    let mut record = state.record.clone();
    let employed = record.employed_days;
    let climbs = has_trait(&record, Trait::Climber);
    let specialization =
        shift_record(&mut record, state.specialization, days, days_begun(from, to));
    let mut employee = state.employee.clone();
    employee.age = record.age;
    employee.retire_in_days = record.retire_in_days;
    employee.wage = Some(record.wage);
    if let Some(expectation) = employee.negotiation_expectation {
        let raise = if climbs {
            0.02 * (((employed + days + EPSILON) / 7.0).floor()
                - ((employed + EPSILON) / 7.0).floor())
        } else {
            0.0
        };
        employee.negotiation_expectation = Some(expectation + raise);
    }
    employee.events = record
        .production_events
        .iter()
        .map(|x| ProductionEvent { delta: x.delta, hours_left: x.hours_left })
        .collect();
    employee.tool_events = Rc::new([]);
    employee.away_hours = record.away_hours;
    employee.missed_days = record.missed_days;
    State {
        peer_gains: state.peer_gains.clone(),
        ..State::new(record, employee, specialization, to)
    }
}

/// The employee after an outcome of `card` taken in `state`: Study buddy
/// gives the coworker it names its points too.
fn after(state: &State, card: &Card, outcome: &Outcome) -> State {
    let mut record = state.record.clone();
    if let Some(items) = &outcome.traits {
        record.traits = items
            .iter()
            .map(|item| match item {
                OutcomeTrait::Held(i) => state.record.traits[*i].clone(),
                OutcomeTrait::New { trait_id, arg } => {
                    TraitRecord::new(Some(*trait_id), arg.as_deref().map_or(0, project::intern))
                }
            })
            .collect();
        record.update_flags();
    }
    for &FieldChange { name, value } in &outcome.set {
        match name {
            "production" => record.production = value,
            "responsibility" => record.responsibility = value,
            "luck" => {
                record.luck = value;
            }
            "traitProduction" => record.trait_production = value,
            "wage" => record.wage = value,
            "climberRaise" => record.climber_raise = value,
            "potentialLeft" => record.potential_left = Some(value),
            "age" => record.age = value,
            "retireInDays" => record.retire_in_days = Some(value),
            _ => {}
        }
    }
    let mut peer_gains = state.peer_gains.clone();
    if card.kind == Kind::StudyBuddy
        && let (Some(stat), Some(id)) = (card.stat, card.coworker.as_deref())
    {
        let mut gains = peer_gains.to_vec();
        gains.push((project::intern(id), stat, card.delta));
        peer_gains = gains.into();
    }
    State {
        peer_gains,
        ..State::new(record, outcome.next.clone(), state.specialization, state.elapsed)
    }
}

/// A coworker's record with Study buddy's `points` on `stat`, the wage
/// following paid Production as a drill's does.
pub(crate) fn gain_record(record: &mut EmployeeRecord, stat: Stat, points: f64) {
    match stat {
        Stat::Production => {
            let before = project::paid_production(record.production, record.trait_production);
            record.production += points;
            let ratio =
                project::paid_production(record.production, record.trait_production) / before;
            record.wage *= ratio;
            record.climber_raise *= ratio;
        }
        Stat::Responsibility => record.responsibility += points,
        // A reported Luck moves with the points given since.
        Stat::Luck => {
            record.training_base_luck.get_or_insert(record.luck);
            record.luck += points;
        }
    }
}

// --- The rules (careerOptions) ---

/// A coworker as encoded: the record, saved specialization on the good (as
/// `State`'s), and their tool, or the tools they hold over the career
/// (`line`, in hours from its start).
struct Peer {
    record: EmployeeRecord,
    specialization: Option<f64>,
    tool: Option<Tool>,
    line: Option<Rc<[Segment]>>,
    /// Study buddy points received (the game's `studyBuddyGain`).
    study_buddy_gain: f64,
}

/// A coworker shifted to an elapsed time, as the projection holds them.
struct ShiftedPeer {
    record: EmployeeRecord,
    /// The saved specialization on the good, 0 without it.
    saved: f64,
    tool: Option<Tool>,
    line: Option<Rc<[Segment]>>,
    /// The hour from the career's start the projection starts at.
    line_start: f64,
}

/// The coworkers at one elapsed time: shifted, with the situation they make.
struct PeersAt {
    peers: Vec<ShiftedPeer>,
    /// The subject's tools over the career (`Model::line`).
    line: Option<Rc<[Segment]>>,
    situation: Situation,
    /// A day's company profit with the coworkers alone, once projected.
    alone: Cell<Option<f64>>,
}

/// A rarity a hand can be dealt from, with its odds among those.
#[derive(Clone, Copy)]
struct RarityOdds {
    rarity: usize,
    probability: f64,
}

/// A step's profit, kept under the step's length in days.
struct StepProfit {
    days: f64,
    profit: f64,
}

/// A card's `lasting` value, under its `card_key`.
struct CardValue {
    key: u64,
    value: Option<f64>,
}

/// A stretch of the working days `lasting` values a card over: `length`
/// days, the coworkers as on day `at` (from the career's start: the
/// coworker's retirement it starts at, or the state's day), with the day's
/// profit of the state there (`base`), measured over the first `window`
/// days of it.
struct Stretch {
    at: f64,
    length: f64,
    window: f64,
    base: f64,
}

/// A day on which a card's day changes, from the career's start: a coworker
/// retires, a tool runs out, or someone is back from an absence (`back`).
#[derive(Clone, Copy)]
struct Change {
    at: f64,
    back: bool,
}

/// `changes` in order, one a day.
fn in_order(mut changes: Vec<Change>) -> Vec<Change> {
    changes.sort_by(|a, b| a.at.total_cmp(&b.at));
    changes.dedup_by(|later, kept| {
        let same = later.at == kept.at;
        kept.back |= same && later.back;
        same
    });
    changes
}

/// A tool `elapsed` hours from now, in the hands of someone away for the
/// first `away` of them: it wears only while they work.
fn tool_after(tool: Tool, elapsed: f64, away: f64) -> Tool {
    Tool { hours: (tool.hours - (elapsed - away).max(0.0)).max(0.0), ..tool }
}

/// What states with one signature share, each worked out once it's asked
/// for. Every step reads the first two; only states that decide read the rest.
#[derive(Default)]
struct StateValues {
    training_row: Option<Option<TrainingRow>>,
    step_profits: Vec<StepProfit>,
    decision: Option<Box<DecisionValues>>,
}

#[derive(Default)]
struct DecisionValues {
    base: Option<f64>,
    card_pool: Option<Rc<KeyedPool>>,
    rarity_odds: Option<Rc<[RarityOdds]>>,
    card_values: Vec<CardValue>,
    /// The stretches `lasting` values over; none when one day as now
    /// counts for all.
    stretches: Option<Option<Rc<[Stretch]>>>,
    plain_hand: Option<f64>,
    fresh_hand: Option<f64>,
    reference: Option<f64>,
}

/// A card's place in a pool: its rarity and its index there.
#[derive(Clone, Copy)]
struct PoolPlace {
    rarity: usize,
    index: usize,
}

/// A dealt hand: the pool it came from and the cards' places in it.
struct Hand {
    pool: Rc<KeyedPool>,
    cards: Vec<PoolPlace>,
}

/// A career's subject as `careerOptions` hands it over: `{ employee,
/// energyValue, hand, planned, tools }`. `employee` is the subject as the
/// rules read them (model.rs); `energyValue` what 10 energy earns
/// elsewhere, a number or a list by day, decoded as a context's (unknown is
/// 0); `hand` a card or null per slot; `planned` true when the roster is a
/// planned one, not the one the game reported Luck for; `tools` the tools
/// each member of the company holds over time, as the team hands them out
/// (`ToolLine`): a member without one keeps their own tool until it runs
/// out. `draws`, by slot (missing or null for any draw): where the card's
/// first draw is kept to, as `(lo, hi)` pairs of the draw's range, spread
/// evenly over them, so a card whose outcomes take different plans can be
/// played once per plan on its own outcomes.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subject {
    pub employee: RulesEmployee,
    pub energy_value: Option<Energy>,
    pub hand: Vec<Option<Card>>,
    #[serde(default)]
    pub draws: Vec<Option<Vec<f64>>>,
    #[serde(default)]
    pub planned: bool,
    #[serde(default)]
    pub tools: Vec<ToolLine>,
}

/// The tools an employee holds over time: `{ employee, spans }`, each span
/// `{ toolType, bonus, from, to }` in hours from now. A tool running out,
/// or one left over when its holder retires, goes to the employee it is
/// worth most to across the team (`Env::tool_lines`).
#[derive(Serialize, Deserialize)]
pub struct ToolLine {
    pub employee: String,
    pub spans: Vec<ToolSpan>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSpan {
    pub tool_type: String,
    pub bonus: f64,
    pub from: f64,
    pub to: f64,
}

impl ToolLine {
    /// The timelines of `snapshot`'s employees from `Env::tool_lines`.
    pub fn of(snapshot: &Snapshot, lines: Vec<Option<Vec<Segment>>>) -> Vec<ToolLine> {
        snapshot
            .employees
            .iter()
            .zip(lines)
            .filter_map(|(e, line)| {
                Some(ToolLine {
                    employee: project::string(e.record.id)?.to_string(),
                    spans: line?
                        .iter()
                        .map(|x| ToolSpan {
                            tool_type: project::string(x.tool_type)
                                .map_or_else(String::new, |t| t.to_string()),
                            bonus: x.bonus,
                            from: x.from,
                            to: x.to,
                        })
                        .collect(),
                })
            })
            .collect()
    }
    fn segments(&self) -> Rc<[Segment]> {
        self.spans
            .iter()
            .map(|x| Segment {
                tool_type: project::intern(&x.tool_type),
                bonus: x.bonus,
                from: x.from,
                to: x.to,
            })
            .collect()
    }
}

/// The work a career model has done: `{ projections, pools }`.
#[derive(Serialize)]
pub struct Metrics {
    pub projections: f64,
    pub pools: f64,
}

/// How far a batch has got: `{ completed, decisions, candidates,
/// transitions }`.
#[derive(Serialize)]
pub struct Progress {
    pub completed: f64,
    pub decisions: f64,
    pub candidates: f64,
    pub transitions: f64,
}

/// The rules of one employee's careers (`careerOptions`): the subject, the
/// coworkers and the hand's arms, with the caches the states share.
pub struct Model {
    /// The PP's money value.
    pp_value: f64,
    /// A toolbox's value, in PP (the projector's is in money).
    toolbox: f64,
    /// The team's scouted Recruits, when the company's hiring is valued
    /// (empty in a disabled company, where nobody works; the projector's
    /// company carries none: the career counts the subject's scouts itself).
    scouting: Option<Rc<Scouting>>,
    pub horizon: f64,
    energy: Energy,
    /// The company's management, for the rarity odds.
    management: f64,
    /// The roster is a planned one: no Luck the game reported holds for it.
    planned: bool,
    projector: DirectProjector,
    gender: Option<Rc<str>>,
    subject: State,
    tool: Option<Tool>,
    /// The subject's tools over the career, in hours from its start.
    line: Option<Rc<[Segment]>>,
    peers: Vec<Peer>,
    pub arms: Vec<Option<Card>>,
    /// By arm, the ranges its first draw is kept to (`Subject`'s `draws`).
    arm_draws: Vec<Option<Rc<[f64]>>>,
    pub slots: Vec<u32>,
    pub skipped: Vec<u32>,
    /// By signature: what the states share, across batches.
    shared: Recent<u64, StateValues, ByHash>,
    /// By the elapsed time's bits.
    peers_at: Recent<u64, Rc<PeersAt>>,
    /// The pools kept states hold, by `pool_key`: states with equal pools
    /// share one.
    pools_seen: HashMap<u64, Vec<Weak<KeyedPool>>, ByHash>,
    /// The cards `reference` prices: a +1 drill of each stat, then a 5%
    /// Negotiation.
    reference_cards: Rc<[KeyedCard]>,
    /// When a coworker retires or returns, or a tool runs out (the
    /// subject's or a coworker's), in order.
    changes: Vec<Change>,
    /// What each set of Study buddy points earns once the subject has
    /// retired (`peer_tail`).
    peer_tails: Vec<(Rc<[(u32, Stat, f64)]>, f64)>,
    pub projections: f64,
    pub pools: f64,
}

impl Model {
    /// The careers of employee `subject` of `snapshot` (`careerOptions`'s
    /// one-company snapshot): only their company is projected, the subject
    /// with the coworkers there. The subject's training base Luck is today's
    /// Luck; their company's recruiting is counted by the career, not by
    /// the projector. `input`: their rules, energy and hand (see `Subject`).
    pub fn new(snapshot: &Snapshot, subject: usize, input: Subject) -> Result<Model, &'static str> {
        let Subject { employee, energy_value, hand, draws, planned, tools: lines } = input;
        for d in draws.iter().flatten() {
            let ordered =
                d.chunks(2).all(|w| w.len() == 2 && 0.0 <= w[0] && w[0] < w[1] && w[1] <= 1.0);
            if d.is_empty() || !ordered {
                return Err("A draw's ranges must be pairs within 0 to 1.");
            }
        }
        let e = &snapshot.employees[subject];
        let horizon = project::working_days(&e.record);
        if !horizon.is_finite() {
            return Err("Working days left are required.");
        }
        if !check::numbers_known(&Env::new(Plan::new(snapshot))) {
            return Err(check::UNKNOWN_NUMBERS);
        }
        let energy = energy_value.unwrap_or(Energy::Number(0.0));
        let pp_value = snapshot.pp_value.ok_or("The PP value is required.")?;
        let company_place = snapshot.first_company(e.record.company);
        let mut company = company_place
            .map_or_else(CompanyRecord::default, |c| snapshot.companies[c].record.clone());
        // In a disabled company a Recruiter doesn't work, so scouts nothing.
        let scouting = company
            .scouting
            .take()
            .map(|table| if company.disabled { Rc::new(Scouting::default()) } else { table });
        let company_id = company_place.map(|c| snapshot.companies[c].record.id);
        let roster: Vec<usize> = (0..snapshot.employees.len())
            .filter(|&x| Some(snapshot.employees[x].record.company) == company_id)
            .collect();
        let member = |x: usize| {
            let peer = &snapshot.employees[x];
            let tool = snapshot.first_tool(peer.equipped).filter(|_| peer.equipped != 0);
            Peer {
                record: peer.record.clone(),
                // Everyone on the good specialises in it, from 0 without
                // saved days.
                specialization: company
                    .product_text
                    .as_ref()
                    .map(|_| peer.saved_days(company.product).unwrap_or(0.0)),
                tool: tool.map(|t| snapshot.tools[t].tool),
                line: lines
                    .iter()
                    .find(|l| project::intern(&l.employee) == peer.record.id)
                    .map(ToolLine::segments),
                study_buddy_gain: peer.study_buddy_gain,
            }
        };
        let mut first = member(subject);
        first.record.training_base_luck = Some(first.record.luck);
        let peers: Vec<Peer> = roster
            .iter()
            .copied()
            .filter(|&x| snapshot.employees[x].record.id != e.record.id)
            .map(member)
            .collect();
        let (management, toolbox_value) = (snapshot.management, snapshot.toolbox_value);
        let roster_size = roster.len() as f64;
        let gender = e.gender.clone();
        // A tool runs out, or another takes its place, where a timeline's
        // segment starts or ends.
        let tools = std::iter::once(&first).chain(&peers).flat_map(|p| match &p.line {
            Some(line) => line.iter().flat_map(|x| [x.from / 24.0, x.to / 24.0]).collect(),
            None => {
                let ends = p.tool.iter().map(|t| runs_out(t.hours, p.record.away_hours) / 24.0);
                ends.collect::<Vec<f64>>()
            }
        });
        let retirements = peers.iter().map(|p| project::working_days(&p.record));
        let returns = peers.iter().map(|p| p.record.away_hours / 24.0);
        let changes = retirements
            .chain(tools)
            .map(|at| Change { at, back: false })
            .chain(returns.map(|at| Change { at, back: true }))
            .filter(|x| x.at.is_finite() && x.at > 0.0)
            .collect();
        let changes = in_order(changes);
        let mut model = Model {
            pp_value,
            toolbox: toolbox_value / pp_value,
            scouting,
            horizon,
            energy,
            management,
            planned,
            projector: DirectProjector::new(company, management, toolbox_value, roster_size),
            gender: gender.filter(|g| !g.is_empty()),
            subject: State::new(first.record, employee, first.specialization, 0.0),
            tool: first.tool,
            line: first.line,
            peers,
            arms: vec![None],
            arm_draws: vec![None],
            slots: Vec::new(),
            skipped: Vec::new(),
            shared: Recent::new(STATES_KEPT),
            peers_at: Recent::new(PEERS_KEPT),
            pools_seen: HashMap::default(),
            reference_cards: crate::cards::Stat::ALL
                .into_iter()
                .map(|stat| Card::drill(stat, 1.0))
                .chain([Card { drop: 0.05, ..Card::new(Kind::Negotiation) }])
                .map(KeyedCard::new)
                .collect(),
            changes,
            peer_tails: Vec::new(),
            projections: 0.0,
            pools: 0.0,
        };
        let subject = model.subject.clone();
        for (slot, card) in hand.into_iter().enumerate() {
            let takeable = card.as_ref().is_some_and(|c| {
                c.kind == Kind::Reroll
                    || !model.capped(&subject, c) && !model.outcomes(&subject, c).is_empty()
            });
            if takeable {
                model.arms.push(card);
                model.arm_draws.push(draws.get(slot).cloned().flatten().map(Rc::from));
                model.slots.push(slot as u32);
            } else {
                model.skipped.push(slot as u32);
            }
        }
        Ok(model)
    }

    pub fn metrics(&self) -> Metrics {
        Metrics { projections: self.projections, pools: self.pools }
    }

    pub fn energy_cost(&self, time: f64) -> f64 {
        rules::energy_on(&self.energy, time)
    }

    /// The coworkers shifted to `elapsed`, and the situation among them.
    fn peers_at(&mut self, elapsed: f64) -> Rc<PeersAt> {
        let key = elapsed.to_bits();
        if let Some(cached) = self.peers_at.get(&key) {
            return cached;
        }
        let peers: Vec<ShiftedPeer> = self
            .peers
            .iter()
            .map(|peer| {
                let mut record = peer.record.clone();
                let specialization = shift_record(
                    &mut record,
                    peer.specialization,
                    elapsed,
                    days_begun(0.0, elapsed),
                );
                let away = peer.record.away_hours;
                let tool = peer.tool.map(|t| tool_after(t, elapsed * 24.0, away));
                ShiftedPeer {
                    record,
                    saved: specialization.unwrap_or(0.0),
                    tool,
                    line: peer.line.clone(),
                    line_start: elapsed * 24.0,
                }
            })
            .collect();
        // The training model's situation: `scene` among the working roster.
        let roster: Vec<&EmployeeRecord> = peers
            .iter()
            .map(|x| &x.record)
            .filter(|record| project::working_days(record) > 0.0)
            .collect();
        let company = &self.projector.company();
        let scene = project::scene_of(company, &roster, &self.subject.record);
        let nonempty = |s: &Option<Rc<str>>| s.clone().filter(|x| !x.is_empty());
        let situation = Situation {
            coworkers: scene.standing.coworkers,
            female_coworkers: scene.standing.female_coworkers,
            same_nationality_coworkers: Some(scene.standing.same_nationality_coworkers != 0.0),
            other_nationalities: scene.standing.other_nationalities,
            place: Some(project::place_name(scene.place)),
            home_core: Some(scene.home_core),
            item_type: nonempty(&company.item_type_text),
            product: nonempty(&company.product_text),
            income_tax: company.tax,
            small_storage: scene.small_storage,
            storage_full: company.full,
            gender: self.gender.clone(),
            coworker_ids: self
                .peers
                .iter()
                .filter(|x| project::working_days(&x.record) > elapsed)
                .filter_map(|x| project::string(x.record.id))
                .collect(),
            study_buddy_received: self
                .peers
                .iter()
                .filter(|x| x.study_buddy_gain > 0.0)
                .filter_map(|x| Some((project::string(x.record.id)?, x.study_buddy_gain)))
                .collect(),
            ..Situation::default()
        };
        drop(roster);
        let shifted =
            Rc::new(PeersAt { peers, line: self.line.clone(), situation, alone: Cell::new(None) });
        self.peers_at.insert(key, shifted.clone());
        shifted
    }

    /// The coworkers' records at `peers_at` with what the state's Study
    /// buddies gave them; none without any.
    fn gained(state: &State, peers_at: &PeersAt) -> Option<Vec<EmployeeRecord>> {
        if state.peer_gains.is_empty() {
            return None;
        }
        let mut records: Vec<EmployeeRecord> =
            peers_at.peers.iter().map(|peer| peer.record.clone()).collect();
        for &(id, stat, points) in state.peer_gains.iter() {
            if let Some(record) = records.iter_mut().find(|r| r.id == id) {
                gain_record(record, stat, points);
            }
        }
        Some(records)
    }
    /// The state and its coworkers then, with their tools (`gained`: their
    /// records with Study buddy's points, when the state gave any).
    fn members<'a>(
        &self,
        state: &'a State,
        peers_at: &'a PeersAt,
        gained: Option<&'a [EmployeeRecord]>,
    ) -> Vec<HeldMember<'a>> {
        self.members_at(state, peers_at, state.elapsed, gained)
    }
    /// The state with the coworkers at `at` (`peers_at`), the tools as then.
    fn members_at<'a>(
        &self,
        state: &'a State,
        peers_at: &'a PeersAt,
        at: f64,
        gained: Option<&'a [EmployeeRecord]>,
    ) -> Vec<HeldMember<'a>> {
        let mut members = Vec::with_capacity(peers_at.peers.len() + 1);
        let away = self.subject.record.away_hours;
        let tool = self.tool.map(|t| tool_after(t, at * 24.0, away));
        members.push(HeldMember {
            employee: &state.record,
            saved: state.specialization.unwrap_or(0.0),
            tool,
            line: peers_at.line.as_deref(),
            line_start: at * 24.0,
        });
        for (i, peer) in peers_at.peers.iter().enumerate() {
            let employee = gained.map_or(&peer.record, |records| &records[i]);
            members.push(Self::peer_member(peer, employee));
        }
        members
    }

    /// `project(e, days)`: a day's (or `days`') company profit, in PP,
    /// recruiting left out.
    fn project(&mut self, state: &State, days: f64) -> f64 {
        self.projections += 1.0;
        let peers_at = self.peers_at(state.elapsed);
        let gained = Self::gained(state, &peers_at);
        let members = self.members(state, &peers_at, gained.as_deref());
        self.projector.value(days * 24.0, &members) / self.pp_value
    }

    /// A day's company profit with the state's subject among the coworkers
    /// as on day `at`, in PP, from the first `days` (`window`) of it. An
    /// absence of the subject's has counted down by then.
    fn project_at(&mut self, state: &State, at: f64, days: f64) -> f64 {
        if state.record.away_hours > 0.0 && at > state.elapsed {
            let mut later = state.clone();
            let gone = (at - state.elapsed) * 24.0;
            later.record.away_hours = (later.record.away_hours - gone).max(0.0);
            // Rounding must not leave a sliver of it on the day they return.
            if later.record.away_hours < EPSILON * 24.0 {
                later.record.away_hours = 0.0;
                // A day as now holds the points saved now (`specializing`).
                later.record.missed_days = 0.0;
            }
            return self.project_there(&later, at, days);
        }
        self.project_there(state, at, days)
    }
    /// `project_at` with the state's record as it is.
    fn project_there(&mut self, state: &State, at: f64, days: f64) -> f64 {
        self.projections += 1.0;
        let peers_at = self.peers_at(at);
        let gained = Self::gained(state, &peers_at);
        let members = self.members_at(state, &peers_at, at, gained.as_deref());
        self.projector.value(days * 24.0, &members) / self.pp_value / days
    }

    /// The part of a day a card's day is measured over: the whole day, or
    /// the part left with under a day to work, as a day's projection holds
    /// only that part of the subject's work. The card's days are then
    /// counted at that part's rate, not at a full day's.
    fn window(state: &State) -> f64 {
        let days = project::working_days(&state.record);
        if days > 0.0 { days.min(1.0) } else { 1.0 }
    }

    /// The coworkers at `peers_at`, without the subject (`gained` as in
    /// `members`).
    fn coworkers<'a>(
        peers_at: &'a PeersAt,
        gained: Option<&'a [EmployeeRecord]>,
    ) -> Vec<HeldMember<'a>> {
        let peers = peers_at.peers.iter().enumerate();
        peers
            .map(|(i, peer)| {
                Self::peer_member(peer, gained.map_or(&peer.record, |records| &records[i]))
            })
            .collect()
    }

    /// A coworker as the projection holds them, as `employee`.
    fn peer_member<'a>(peer: &'a ShiftedPeer, employee: &'a EmployeeRecord) -> HeldMember<'a> {
        HeldMember {
            employee,
            saved: peer.saved,
            tool: peer.tool,
            line: peer.line.as_deref(),
            line_start: peer.line_start,
        }
    }

    /// A day's company profit without the subject: the coworkers alone at
    /// `elapsed`, with what the state's Study buddies gave them, 0 with
    /// nobody else.
    fn without(&mut self, state: &State, elapsed: f64) -> f64 {
        let peers_at = self.peers_at(elapsed);
        let gained = Self::gained(state, &peers_at);
        if gained.is_none()
            && let Some(value) = peers_at.alone.get()
        {
            return value;
        }
        let members = Self::coworkers(&peers_at, gained.as_deref());
        let value = if members.is_empty() {
            0.0
        } else {
            self.projections += 1.0;
            self.projector.value(24.0, &members) / self.pp_value
        };
        if gained.is_none() {
            peers_at.alone.set(Some(value));
        }
        value
    }

    /// What the coworkers make alone from `from` to `to` days into a step
    /// that starts on day `elapsed`, in PP: `without`'s day, over that part
    /// alone, so one who retires within it makes nothing after.
    fn alone(&mut self, state: &State, elapsed: f64, from: f64, to: f64) -> f64 {
        if from == 0.0 && to == 1.0 {
            return self.without(state, elapsed);
        }
        let peers_at = self.peers_at(elapsed);
        if peers_at.peers.is_empty() {
            return 0.0;
        }
        let gained = Self::gained(state, &peers_at);
        let members = Self::coworkers(&peers_at, gained.as_deref());
        self.projections += 1.0;
        let mut value = self.projector.value(to * 24.0, &members);
        if from > 0.0 {
            self.projections += 1.0;
            value -= self.projector.value(from * 24.0, &members);
        }
        value / self.pp_value
    }

    /// What the Study buddy points the state gave earn after the horizon, in
    /// PP: the coworkers alone from then until the last of them retires,
    /// with the points against without. The points stay with the coworkers
    /// once the subject has retired; 0 without any.
    fn peer_tail(&mut self, state: &State) -> f64 {
        if state.peer_gains.is_empty() {
            return 0.0;
        }
        if let Some(&(_, value)) = self.peer_tails.iter().find(|x| x.0[..] == state.peer_gains[..])
        {
            return value;
        }
        let peers_at = self.peers_at(self.horizon);
        let days =
            peers_at.peers.iter().map(|p| project::working_days(&p.record)).fold(0.0, f64::max);
        let value = match Self::gained(state, &peers_at) {
            Some(gained) if days > 0.0 => {
                self.projections += 2.0;
                let with =
                    self.projector.value(days * 24.0, &Self::coworkers(&peers_at, Some(&gained)));
                let without = self.projector.value(days * 24.0, &Self::coworkers(&peers_at, None));
                (with - without) / self.pp_value
            }
            _ => 0.0,
        };
        self.peer_tails.push((state.peer_gains.clone(), value));
        value
    }

    /// When the subject as in `state` retires, in days from the career's
    /// start: past the horizon by the days Health kicks add.
    fn retires(state: &State) -> f64 {
        state.elapsed + project::working_days(&state.record)
    }
    /// What the subject's scouts add over the team's other Recruiters from
    /// day `from` and before day `to`, in PP, with the subject as in
    /// `state`: nothing without Recruiter. Steps that follow one another
    /// count each day once. They scout until they retire, past the horizon
    /// by a Health kick's days.
    fn recruiting(&self, state: &State, from: f64, to: f64) -> f64 {
        if state.record.flags & RECRUITER == 0 {
            return 0.0;
        }
        let Some(scouting) = self.scouting.as_deref() else { return 0.0 };
        scouting.recruiter_value(state.record.id, from, to, Self::retires(state)) / self.pp_value
    }
    /// What Recruiter adds for the subject from the state's day until they
    /// retire, in PP, as the keep step counts it on day 0. None when the
    /// company's hiring isn't valued.
    fn recruiter_value(&self, state: &State) -> Option<f64> {
        let scouting = self.scouting.as_deref()?;
        let until = Self::retires(state);
        let value = scouting.recruiter_value(state.record.id, state.elapsed, f64::INFINITY, until);
        Some(value / self.pp_value)
    }
    /// What the Recruiter trait the state holds is worth from its day on;
    /// 0 without it.
    fn recruiter_held(&mut self, state: &State) -> f64 {
        if state.record.flags & RECRUITER == 0 {
            return 0.0;
        }
        self.context(state).recruiter_value.unwrap_or(0.0)
    }

    /// The context the rules price the state in.
    fn context(&mut self, state: &State) -> Rc<Context> {
        if let Some(context) = state.context.get() {
            return context.clone();
        }
        let peers_at = self.peers_at(state.elapsed);
        let mut situation = peers_at.situation.clone();
        situation.tenure_days = state.record.tenure;
        situation.employed_days = state.record.employed_days;
        // A seat a coworker frees on retiring is taken again, as the
        // projection counts it: a lone-only trait the subject gains works
        // only where they have no coworkers from the start.
        let seats_filled = !self.peers.is_empty() && self.projector.company().capacity >= 2.0;
        let context = Rc::new(Context {
            toolbox_value: self.toolbox,
            pp_value: Some(self.pp_value),
            recruiter_value: self.recruiter_value(state),
            seats_filled,
            situation: Rc::new(situation),
            ..Context::default()
        });
        let _ = state.context.set(context.clone());
        context
    }

    /// The state as the rules read it: wage per paid point, which cards move.
    fn model(&mut self, state: &State) -> Rc<RulesEmployee> {
        if let Some(model) = state.model.get() {
            return model.clone();
        }
        // Long shot's chance reads Luck as training does: with the
        // coworkers' effects then.
        let training_luck =
            self.dealing_row(state).map(|row| row.luck_sum).or(state.employee.training_luck);
        let pp_value = self.pp_value;
        state
            .model
            .get_or_init(|| {
                let employee = &state.employee;
                let wage_expectation = match employee.wage {
                    Some(wage) => wage / (rules::paid_production(employee) / 4.0 * pp_value),
                    None => employee.wage_expectation,
                };
                Rc::new(RulesEmployee { wage_expectation, training_luck, ..employee.clone() })
            })
            .clone()
    }

    fn outcomes(&mut self, state: &State, card: &Card) -> Vec<Outcome> {
        let model = self.model(state);
        let context = self.context(state);
        rules::card_outcomes(&model, card, &context)
    }

    /// What the states with this one's signature share.
    fn shared(&mut self, state: &State) -> &mut StateValues {
        self.shared.get_or_insert_with(state.signature(), StateValues::default)
    }
    /// What the deciding states with this one's signature share.
    fn decision(&mut self, state: &State) -> &mut DecisionValues {
        self.shared(state).decision.get_or_insert_with(Box::default)
    }

    /// A day's company profit in the state, over its `window`.
    fn base(&mut self, state: &State) -> f64 {
        if let Some(value) = self.decision(state).base {
            return value;
        }
        let window = Self::window(state);
        let value = self.project(state, window) / window;
        self.decision(state).base = Some(value);
        value
    }

    /// The state's `instant` row at hour 0 (trainings a day, Luck).
    fn training_row(&mut self, state: &State) -> Option<TrainingRow> {
        if let Some(row) = self.shared(state).training_row {
            return row;
        }
        let peers_at = self.peers_at(state.elapsed);
        let gained = Self::gained(state, &peers_at);
        let members = self.members(state, &peers_at, gained.as_deref());
        let row = self.projector.row(&members, state.record.id);
        self.shared(state).training_row = Some(row);
        row
    }
    /// The row whose Luck hands are dealt at and Long shot reads: none on
    /// the reported roster when the game reported no Luck for them, where
    /// their own Luck stands in, as the rules read it without a report. A
    /// planned roster is never the reported one.
    fn dealing_row(&mut self, state: &State) -> Option<TrainingRow> {
        let reported = state.record.observed_luck.or(state.record.training_luck).is_some()
            || state.employee.training_luck.is_some();
        let planned = self.planned;
        self.training_row(state).filter(|row| reported || planned || !row.intact)
    }
    /// Trainings a day: Trainer coworkers add some; the game's reported
    /// allowance stands while the roster is the reported one.
    fn training_rate(&mut self, state: &State) -> f64 {
        self.training_row(state).map_or(1.0, |row| row.trainings_per_day)
    }

    /// The cards a hand can be dealt, by rarity.
    fn card_pool(&mut self, state: &State) -> Rc<KeyedPool> {
        if let Some(pool) = &self.decision(state).card_pool {
            return pool.clone();
        }
        self.pools += 1.0;
        let model = self.model(state);
        let context = self.context(state);
        let price = |card: &Card| {
            Ok(if card.kind == Kind::Negotiation && !rules::can_negotiate(&model, card.drop) {
                None
            } else {
                Some(0.0)
            })
        };
        let pool = rules::model_only(rules::card_pool(
            &model,
            &context,
            &Price::Given(&price),
            1.0,
            &Memo::default(),
        ));
        let seen = self.pools_seen.entry(pool_key(&pool)).or_default();
        seen.retain(|x| x.strong_count() > 0);
        let pool = match seen.iter().filter_map(Weak::upgrade).find(|x| x.cards == pool) {
            Some(x) => x,
            None => {
                let pool = Rc::new(KeyedPool::new(pool));
                seen.push(Rc::downgrade(&pool));
                pool
            }
        };
        self.decision(state).card_pool = Some(pool.clone());
        pool
    }

    /// The rarities a hand can be dealt from, with their odds.
    fn rarity_odds(&mut self, state: &State) -> Rc<[RarityOdds]> {
        if let Some(odds) = &self.decision(state).rarity_odds {
            return odds.clone();
        }
        let pool = self.card_pool(state);
        let luck = self.dealing_row(state).map_or(state.record.luck, |row| row.luck);
        let all = rules::hand_odds(luck, self.management, state.employee.training_boost);
        let open: Vec<usize> = (0..Rarity::ALL.len())
            .filter(|&r| pool.cards.0[r].len() as f64 >= CFG.hand_size && all[r] > 0.0)
            .collect();
        let total = open.iter().fold(0.0, |sum, &r| sum + all[r]);
        let odds: Rc<[RarityOdds]> = open
            .iter()
            .map(|&rarity| RarityOdds { rarity, probability: all[rarity] / total })
            .collect();
        self.decision(state).rarity_odds = Some(odds.clone());
        odds
    }

    /// The stretches `lasting` values a card over: cut where a coworker
    /// retires or returns or a tool runs out with at least `CHANGE_SHARE` of
    /// the subject's working days left, and where the subject returns, as
    /// the days before earn nothing of their own. None without such a
    /// change: a day as now counts for all. A stretch that ends at a return
    /// is measured up to it at most: the day after would count as it.
    fn stretches(&mut self, state: &State) -> Option<Rc<[Stretch]>> {
        if let Some(stretches) = &self.decision(state).stretches {
            return stretches.clone();
        }
        let start = state.elapsed;
        let end = start + project::working_days(&state.record);
        let last = end - (end - start) * CHANGE_SHARE;
        let mut cuts: Vec<Change> = self
            .changes
            .iter()
            .copied()
            .filter(|x| x.at > start + EPSILON && x.at <= last)
            .collect();
        let back = start + state.record.away_hours / 24.0;
        if back > start + EPSILON && back < end - EPSILON {
            cuts.push(Change { at: back, back: true });
            cuts = in_order(cuts);
        }
        let stretches = if cuts.is_empty() {
            None
        } else {
            cuts.push(Change { at: end, back: false });
            let full = Self::window(state);
            let mut stretches = Vec::with_capacity(cuts.len());
            let mut at = start;
            for to in cuts {
                let length = to.at - at;
                let window = if to.back { full.min(length) } else { full };
                let base = if at == start && window == full {
                    self.base(state)
                } else {
                    self.project_at(state, at, window)
                };
                stretches.push(Stretch { at, length, window, base });
                at = to.at;
            }
            Some(Rc::from(stretches))
        };
        self.decision(state).stretches = Some(stretches.clone());
        stretches
    }

    /// What a card that changes how fast the subject specializes (Quick
    /// study) adds over the working days left, in PP: a day's projection
    /// holds the points saved now, and the points come a day at a time
    /// (`days_begun`). The points each day holds more or fewer than in
    /// `state`, at what a point earns a day in `next` (its `window`'s rate).
    /// Hours away earn nothing on them, and the days missed give none.
    fn specializing(&mut self, state: &State, next: &State, window: f64) -> f64 {
        let Some(saved) = state.specialization else { return 0.0 };
        let max = CFG.specialization_max;
        let rate = |s: &State| if has_trait(&s.record, Trait::QuickStudy) { 2.0 } else { 1.0 };
        let (before, after) = (rate(state), rate(next));
        if before == after || saved >= max {
            return 0.0;
        }
        let start = state.elapsed;
        let end = start + project::working_days(&state.record);
        let back = start + state.record.away_hours / 24.0;
        let first = (start + EPSILON).floor();
        let mut points = 0.0;
        let mut begun = 0.0;
        while first + begun < end - EPSILON {
            let to = (first + begun + 1.0).min(end);
            let from = (first + begun).max(back).min(to);
            let days = begun - state.record.missed_days;
            let gained = (saved + days * after).min(max) - (saved + days * before).min(max);
            points += (to - from) * gained;
            begun += 1.0;
        }
        if points == 0.0 {
            return 0.0;
        }
        let step = if saved + 1.0 <= max { 1.0 } else { -1.0 };
        let mut now = next.clone();
        now.record.away_hours = 0.0;
        now.record.missed_days = 0.0;
        let mut more = now.clone();
        more.specialization = Some(saved + step);
        more.cached_signature = Cell::new(None);
        let point = (self.project(&more, window) - self.project(&now, window)) / window / step;
        points * point
    }

    /// Career PP of a card taken now against taking nothing: a day's change
    /// in company profit (at its `window`'s rate) over the working days
    /// left, and what a Recruiter trait gained or lost adds over the seats
    /// still to open. Kept under the card's `key`. None if it can't be
    /// taken. Where a coworker retires or a tool runs out well before the
    /// subject, or someone returns (`stretches`), the days before and after
    /// count apart, each with the coworkers and tools then.
    fn lasting(&mut self, state: &State, card: &Card, key: u64) -> Option<f64> {
        if let Some(cached) = self.decision(state).card_values.iter().find(|x| x.key == key) {
            return cached.value;
        }
        let outcomes = self.outcomes(state, card);
        let stretches = if outcomes.is_empty() { None } else { self.stretches(state) };
        let value = if outcomes.is_empty() {
            None
        } else if let Some(stretches) = stretches {
            let held = self.recruiter_held(state);
            let days = project::working_days(&state.record);
            let window = Self::window(state);
            let last = &stretches[stretches.len() - 1];
            let mut sum = 0.0;
            let mut recruiting = 0.0;
            let mut longer = 0.0;
            for outcome in &outcomes {
                let next = after(state, card, outcome);
                let mut total = self.specializing(state, &next, window);
                let mut day = 0.0;
                for stretch in stretches.iter() {
                    day = self.project_at(&next, stretch.at, stretch.window);
                    total += (day - stretch.base) * stretch.length;
                }
                sum += outcome.probability * total;
                recruiting += outcome.probability * (self.recruiter_held(&next) - held);
                // Health kick: the days it adds come after the last stretch.
                let added = project::working_days(&next.record) - days;
                if added != 0.0 {
                    longer += outcome.probability * (day - self.without(&next, last.at)) * added;
                }
            }
            let value = sum + longer;
            Some(if recruiting == 0.0 { value } else { value + recruiting })
        } else {
            let held = self.recruiter_held(state);
            let days = project::working_days(&state.record);
            let window = Self::window(state);
            let mut sum = 0.0;
            let mut recruiting = 0.0;
            let mut longer = 0.0;
            let mut studying = 0.0;
            for outcome in &outcomes {
                let next = after(state, card, outcome);
                let day = self.project(&next, window) / window;
                sum += outcome.probability * day;
                studying += outcome.probability * self.specializing(state, &next, window);
                recruiting += outcome.probability * (self.recruiter_held(&next) - held);
                // Health kick: what the employee adds to the company's day
                // (the day with them less the coworkers alone) on the days
                // it adds.
                let added = project::working_days(&next.record) - days;
                if added != 0.0 {
                    longer +=
                        outcome.probability * (day - self.without(&next, state.elapsed)) * added;
                }
            }
            let value = (sum - self.base(state)) * days + longer + studying;
            Some(if recruiting == 0.0 { value } else { value + recruiting })
        };
        self.decision(state).card_values.push(CardValue { key, value });
        value
    }

    /// A plain hand's card, Reroll left out and Second Wind at 0. Two new
    /// habits count as the sum of each alone.
    fn estimate(&mut self, state: &State, card: &Card, keys: &CardKeys) -> f64 {
        match card.kind {
            Kind::SecondWind => 0.0,
            Kind::HabitPair => {
                let mut sum = 0.0;
                for habit in &keys.habits {
                    sum += self.lasting(state, &habit.card, habit.key).unwrap_or(0.0);
                }
                sum
            }
            _ => self.lasting(state, card, keys.key).unwrap_or(0.0),
        }
    }

    /// A fresh hand's expected best card, Reroll left out, each card at
    /// `estimate` and a Cram less the training it gives up (`cram_cost`
    /// against this value): what Second Wind and Cram add or take away
    /// inside a fresh hand. That value P solves P = E[best of the hand, a
    /// Cram less its cost at P].
    fn plain_hand(&mut self, state: &State) -> f64 {
        if let Some(value) = self.decision(state).plain_hand {
            return value;
        }
        let pool = self.card_pool(state);
        let odds = self.rarity_odds(state);
        let terms = self.cram_terms(state, state.elapsed);
        // The hands without a Cram add a fixed amount; the others depend on
        // P, kept with each Cram's place and its `lasting` value.
        let mut fixed = 0.0;
        let mut moving: Vec<(f64, Vec<Vec<f64>>, Vec<(usize, usize, f64)>)> = Vec::new();
        for &RarityOdds { rarity, probability } in odds.iter() {
            let mut groups = Vec::with_capacity(pool.groups[rarity].len());
            let mut crams = Vec::new();
            for places in &pool.groups[rarity] {
                let mut values = Vec::with_capacity(places.len());
                for &i in places {
                    let card = &pool.cards.0[rarity][i].card;
                    let keys = &pool.keys[rarity][i];
                    match card.kind {
                        Kind::Reroll => continue,
                        Kind::Cram if terms.is_some() => {
                            let value = self.lasting(state, card, keys.key);
                            if let Some(value) = value {
                                crams.push((groups.len(), values.len(), value));
                            }
                            values.push(value.unwrap_or(0.0));
                        }
                        _ => values.push(self.estimate(state, card, keys)),
                    }
                }
                groups.push(values);
            }
            if crams.is_empty() {
                fixed += probability * rules::expected_best(&groups, CFG.hand_size);
            } else {
                moving.push((probability, groups, crams));
            }
        }
        let value = match terms {
            Some((share, energy)) if !moving.is_empty() => {
                let mut hand = |v: f64| {
                    let cost = (v * share - energy).max(0.0);
                    let mut sum = fixed;
                    for (probability, groups, crams) in moving.iter_mut() {
                        for &(g, i, value) in crams.iter() {
                            groups[g][i] = value - cost;
                        }
                        sum += *probability * rules::expected_best(groups, CFG.hand_size);
                    }
                    sum
                };
                // P - hand(P) is piecewise linear and increasing (a slope of
                // 1 plus the chance a Cram is the best card, times its
                // share), so secant steps from no cost land on its root.
                let tolerance = |v: f64| 1e-12 * v.abs().max(1.0);
                let (mut x0, mut g0) = (0.0, hand(0.0));
                let mut value = g0;
                if g0.abs() > tolerance(x0) {
                    let mut x1 = value;
                    for _ in 0..100 {
                        let g1 = hand(x1) - x1;
                        value = x1 + g1;
                        if g1.abs() <= tolerance(x1) || g1 == g0 {
                            break;
                        }
                        let next = x1 - g1 * (x1 - x0) / (g1 - g0);
                        (x0, g0, x1) = (x1, g1, next);
                    }
                }
                value
            }
            _ => fixed,
        };
        self.decision(state).plain_hand = Some(value);
        value
    }

    /// A fresh hand's expected best card as the policy picks: each card at
    /// its score (Double down at 0, Second Wind and Cram against the plain
    /// hand), and a Reroll worth a new hand. That value V solves
    /// V = E[best of the hand, the Reroll at V]: a boosted hand is Uncommon
    /// far more often, and an Uncommon hand often holds a Reroll.
    fn fresh_hand(&mut self, state: &State) -> f64 {
        if let Some(value) = self.decision(state).fresh_hand {
            return value;
        }
        let pool = self.card_pool(state);
        let odds = self.rarity_odds(state);
        let time = state.elapsed;
        // The hands without a Reroll add a fixed amount; the others depend
        // on V, kept with the Reroll's place in their groups.
        let mut fixed = 0.0;
        let mut moving: Vec<(f64, Vec<Vec<f64>>, usize)> = Vec::new();
        for &RarityOdds { rarity, probability } in odds.iter() {
            let mut groups = Vec::with_capacity(pool.groups[rarity].len());
            let mut reroll = None;
            for places in &pool.groups[rarity] {
                if places.iter().any(|&i| pool.cards.0[rarity][i].card.kind == Kind::Reroll) {
                    reroll = Some(groups.len());
                    groups.push(vec![0.0]);
                    continue;
                }
                let mut values = Vec::with_capacity(places.len());
                for &i in places {
                    let card = &pool.cards.0[rarity][i].card;
                    values.push(self.hand_score(state, card, &pool.keys[rarity][i], time));
                }
                groups.push(values);
            }
            match reroll {
                Some(at) => moving.push((probability, groups, at)),
                None => fixed += probability * rules::expected_best(&groups, CFG.hand_size),
            }
        }
        let mut hand = |v: f64| {
            let mut sum = fixed;
            for (probability, groups, at) in moving.iter_mut() {
                groups[*at][0] = v;
                sum += *probability * rules::expected_best(groups, CFG.hand_size);
            }
            sum
        };
        // V - hand(V) is piecewise linear and increasing (a slope of 1 less
        // the chance the Reroll is the best card), so secant steps from the
        // plain hand land on its root in a few tries.
        let tolerance = |v: f64| 1e-12 * v.abs().max(1.0);
        let mut x0 = self.plain_hand(state);
        let mut g0 = hand(x0) - x0;
        let mut value = x0 + g0;
        if g0.abs() > tolerance(x0) {
            let mut x1 = value;
            for _ in 0..100 {
                let g1 = hand(x1) - x1;
                value = x1 + g1;
                if g1.abs() <= tolerance(x1) || g1 == g0 {
                    break;
                }
                let next = x1 - g1 * (x1 - x0) / (g1 - g0);
                (x0, g0, x1) = (x1, g1, next);
            }
        }
        self.decision(state).fresh_hand = Some(value);
        value
    }

    /// A card's score inside a fresh hand: Double down at 0, Second Wind
    /// and Cram against the plain hand, Two new habits as the sum of each
    /// alone (`estimate`), 0 where it can't be taken.
    fn hand_score(&mut self, state: &State, card: &Card, keys: &CardKeys, time: f64) -> f64 {
        match card.kind {
            Kind::DoubleDown => 0.0,
            Kind::HabitPair => self.estimate(state, card, keys),
            _ => self.score_with(state, card, keys.key, time, true).unwrap_or(0.0),
        }
    }

    /// An ordinary hand's typical best card: the best +1 drill, or a 5%
    /// Negotiation where it can be taken.
    fn reference(&mut self, state: &State) -> f64 {
        if let Some(value) = self.decision(state).reference {
            return value;
        }
        let cards = self.reference_cards.clone();
        let (negotiation, drills) =
            cards.split_last().expect("the reference ends with its Negotiation");
        let mut value: f64 = 0.0;
        for drill in drills {
            value = value.max(self.lasting(state, &drill.card, drill.key).unwrap_or(0.0));
        }
        let model = self.model(state);
        value = value.max(if rules::can_negotiate(&model, negotiation.card.drop) {
            self.lasting(state, &negotiation.card, negotiation.key).unwrap_or(0.0)
        } else {
            0.0
        });
        self.decision(state).reference = Some(value);
        value
    }

    /// A training at `cost` in energy: the state the hand is dealt in (one
    /// potential spent) if the training is worth it, None to leave it. It
    /// is worth it when an ordinary hand's typical best card earns more, or
    /// the average hand's best card does (an employee whose +1 cards earn
    /// little can still hold a hand that pays). Both are valued in the
    /// state dealt, as the hand is: its cards and the trainings left after
    /// it are the ones the pick sees.
    fn draw(&mut self, state: &State, cost: f64) -> Option<State> {
        let dealt = state.trained();
        (self.reference(&dealt) > cost || self.fresh_hand(&dealt) > cost).then_some(dealt)
    }

    /// A Second Wind that would take potentialMax past the cap.
    fn capped(&self, state: &State, card: &Card) -> bool {
        card.kind == Kind::SecondWind
            && state
                .employee
                .potential_max
                .is_none_or(|potential_max| potential_max + card.gain > CFG.potential_max_cap)
    }

    /// A hand dealt after this one, the plain or the fresh hand: as this
    /// state's, without a boost held, which the card taken now uses up.
    fn later_hand(&mut self, state: &State, plain: bool) -> f64 {
        if state.employee.training_boost {
            return self.later_hand(&state.boosted(false), plain);
        }
        if plain { self.plain_hand(state) } else { self.fresh_hand(state) }
    }

    /// Second Wind: each extra training comes after the potential already
    /// left, so it is worth a fresh hand discounted to the hours of work then
    /// remaining (`rules::worth_at`), less what its energy would earn that day.
    fn second_wind_value(&mut self, state: &State, card: &Card, time: f64, plain: bool) -> f64 {
        let days = project::working_days(&state.record);
        let rate = self.training_rate(state);
        // A hand is dealt only with potential left.
        let Some(left) = state.record.potential_left else { return 0.0 };
        if days <= 0.0 || rate <= 0.0 {
            return 0.0;
        }
        let fresh = self.later_hand(state, plain);
        let mut total = 0.0;
        let mut j = 1.0;
        while j <= card.gain {
            let until = (left + j) / rate;
            total += (rules::worth_at(&state.employee, fresh, until)
                - self.energy_cost(time + until))
            .max(0.0);
            j += 1.0;
        }
        total
    }

    /// Cram's cost: the last training left, a fresh hand discounted to the
    /// hours of work left then, less what its energy would earn that day.
    fn cram_cost(&mut self, state: &State, time: f64, plain: bool) -> f64 {
        let Some((share, energy)) = self.cram_terms(state, time) else { return 0.0 };
        let fresh = self.later_hand(state, plain);
        (fresh * share - energy).max(0.0)
    }
    /// What `cram_cost` takes from a fresh hand's value: the share of the
    /// hours of work left when the last training comes, and what its
    /// energy would earn that day. None when no training is left to lose.
    fn cram_terms(&mut self, state: &State, time: f64) -> Option<(f64, f64)> {
        let days = project::working_days(&state.record);
        let rate = self.training_rate(state);
        let left = state.record.potential_left?;
        if days <= 0.0 || rate <= 0.0 || left <= 0.0 {
            return None;
        }
        let until = left / rate;
        Some((rules::share_left(&state.employee, until), self.energy_cost(time + until)))
    }

    /// Double down: the next hand without commons against an ordinary one,
    /// discounted to the hours of work left when it comes.
    fn double_down_value(&mut self, state: &State) -> f64 {
        let days = project::working_days(&state.record);
        let rate = self.training_rate(state);
        if days <= 0.0 || rate <= 0.0 {
            return 0.0;
        }
        let gain = self.fresh_hand(&state.boosted(true)) - self.fresh_hand(state);
        rules::worth_at(&state.employee, gain, 1.0 / rate)
    }

    /// The policy's score of a card in a hand (its value kept under `key`);
    /// None if it can't be taken.
    fn score(&mut self, state: &State, card: &Card, key: u64, time: f64) -> Option<f64> {
        self.score_with(state, card, key, time, false)
    }
    /// `score`, Second Wind and Cram against the plain hand if `plain`.
    fn score_with(
        &mut self,
        state: &State,
        card: &Card,
        key: u64,
        time: f64,
        plain: bool,
    ) -> Option<f64> {
        if card.kind == Kind::Reroll {
            return Some(self.fresh_hand(state));
        }
        if self.capped(state, card) {
            return None;
        }
        match card.kind {
            Kind::SecondWind => return Some(self.second_wind_value(state, card, time, plain)),
            Kind::DoubleDown => {
                let model = self.model(state);
                let context = self.context(state);
                if !rules::offered(&model, card, &context) {
                    return None;
                }
                return Some(self.double_down_value(state));
            }
            _ => {}
        }
        // Study buddy's value holds the coworker's points (`after`).
        let value = self.lasting(state, card, key)?;
        Some(match card.kind {
            Kind::Cram => value - self.cram_cost(state, time, plain),
            _ => value,
        })
    }

    /// The outcome `draw` picks: the last one takes what rounding leaves.
    fn pick(&mut self, state: &State, card: &Card, draw: f64) -> Result<Outcome, &'static str> {
        let mut options = self.outcomes(state, card);
        let mut remaining = draw;
        for (i, outcome) in options.iter().enumerate() {
            remaining -= outcome.probability;
            if remaining < 0.0 {
                return Ok(options.swap_remove(i));
            }
        }
        options.pop().ok_or("Ineligible career card.")
    }
    fn apply(&mut self, state: &State, card: &Card, draw: f64) -> Result<State, &'static str> {
        let outcome = self.pick(state, card, draw)?;
        Ok(after(state, card, &outcome))
    }

    /// `next(e, time)`.
    fn next(&mut self, state: &State, time: f64) -> f64 {
        let rate = self.training_rate(state);
        if rate > 0.0 { time + 1.0 / rate } else { f64::INFINITY }
    }

    /// `advance(e, from, to)`: the state at `to` and the profit on the
    /// way, `from < to` (both finite: the engine steps within the horizon,
    /// or past it by the days Health kicks add).
    /// The seats that open on the way count from the state's day; the
    /// engine's steps start there, so `to` ends one and starts the next.
    /// Past the horizon the other arms have ended, so a step counts the
    /// subject's part of the company's day: what the coworkers make alone
    /// is left out.
    fn advance(&mut self, state: &State, from: f64, to: f64) -> (State, f64) {
        let days = to - from;
        let cached = self.shared(state).step_profits.iter().find(|x| x.days == days);
        let profit = match cached {
            Some(cached) => cached.profit,
            None => {
                let until = if from == state.elapsed { to } else { state.elapsed + days };
                let recruiting = self.recruiting(state, state.elapsed, until);
                let profit = self.project(state, days);
                let profit = if recruiting == 0.0 { profit } else { profit + recruiting };
                self.shared(state).step_profits.push(StepProfit { days, profit });
                profit
            }
        };
        let past = from.max(self.horizon);
        let profit = if to > past {
            profit - self.alone(state, state.elapsed, past - from, days)
        } else {
            profit
        };
        (shifted(state, from, to), profit)
    }

    /// The cards dealt: a rarity by its odds, then `handSize` cards from it.
    fn hand(&mut self, state: &State, random: impl Fn(i32) -> f64) -> Hand {
        let pool = self.card_pool(state);
        let odds = self.rarity_odds(state);
        if odds.is_empty() {
            return Hand { pool, cards: Vec::new() };
        }
        let mut roll = random(0);
        let mut rarity = odds[odds.len() - 1].rarity;
        for option in odds.iter() {
            roll -= option.probability;
            if roll < 0.0 {
                rarity = option.rarity;
                break;
            }
        }
        // Three different kinds, then a card of each (`rules::hand_group`).
        let mut left: Vec<usize> = (0..pool.groups[rarity].len()).collect();
        let mut cards = Vec::with_capacity(CFG.hand_size as usize);
        let mut i = 0;
        while (i as f64) < CFG.hand_size {
            let at = (random(i + 1) * left.len() as f64).floor() as usize;
            if at < left.len() {
                let places = &pool.groups[rarity][left.remove(at)];
                let index = if places.len() == 1 {
                    places[0]
                } else {
                    let j = (random(i + 4) * places.len() as f64).floor() as usize;
                    places[j.min(places.len() - 1)]
                };
                cards.push(PoolPlace { rarity, index });
            }
            i += 1;
        }
        Hand { pool, cards }
    }
}

// --- The engine (EmployeeCareer.batch) ---

/// Running means and co-moments of every arm's career total, plus summed
/// cumulative profit by day for the chart. Mergeable (Chan et al.). Crosses
/// as `{ n, mean, m2, curve }`.
#[derive(Serialize, Deserialize)]
pub struct Stats {
    /// Careers sampled.
    #[serde(rename = "n")]
    pub count: f64,
    /// Per arm, the mean career total.
    pub mean: Vec<f64>,
    /// Per pair of arms, the summed products of their totals' deviations
    /// from the means: the second central co-moments, not yet divided.
    pub m2: Vec<Vec<f64>>,
    /// Per arm, the cumulative profit by day, summed over careers.
    pub curve: Vec<Vec<f64>>,
}

impl Stats {
    fn new(arms: usize, days: usize) -> Stats {
        Stats {
            count: 0.0,
            mean: vec![0.0; arms],
            m2: vec![vec![0.0; arms]; arms],
            curve: vec![vec![0.0; days]; arms],
        }
    }
    fn add(&mut self, totals: &[f64], paths: &[Vec<f64>]) {
        self.count += 1.0;
        let count = self.count;
        let before: Vec<f64> = totals.iter().zip(&self.mean).map(|(x, m)| x - m).collect();
        for (mean, deviation) in self.mean.iter_mut().zip(&before) {
            *mean += deviation / count;
        }
        for (row, deviation) in self.m2.iter_mut().zip(&before) {
            for ((m2, total), mean) in row.iter_mut().zip(totals).zip(&self.mean) {
                *m2 += deviation * (total - mean);
            }
        }
        for (curve, path) in self.curve.iter_mut().zip(paths) {
            for (c, &x) in curve.iter_mut().zip(path) {
                *c += x;
            }
        }
    }
}

/// `merge(a, b)` for two non-empty batches.
pub fn merge(a: &Stats, b: &Stats) -> Result<Stats, &'static str> {
    if a.mean.len() != b.mean.len()
        || a.curve.first().map(Vec::len) != b.curve.first().map(Vec::len)
    {
        return Err("Incompatible career batches");
    }
    let count = a.count + b.count;
    let d: Vec<f64> = b.mean.iter().zip(&a.mean).map(|(x, y)| x - y).collect();
    Ok(Stats {
        count,
        mean: a.mean.iter().enumerate().map(|(i, m)| m + d[i] * b.count / count).collect(),
        m2: a
            .m2
            .iter()
            .enumerate()
            .map(|(i, row)| {
                row.iter()
                    .enumerate()
                    .map(|(j, v)| v + b.m2[i][j] + d[i] * d[j] * a.count * b.count / count)
                    .collect()
            })
            .collect(),
        curve: a
            .curve
            .iter()
            .enumerate()
            .map(|(i, row)| row.iter().enumerate().map(|(t, v)| v + b.curve[i][t]).collect())
            .collect(),
    })
}

/// `careerCompare`'s result for arms i and j.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    /// Arm i's mean less arm j's.
    pub mean: f64,
    /// The difference's standard error; None (null) below 2 samples.
    pub standard_error: Option<f64>,
}

/// `compare(s, i, j)`: from the sample count, the two arms' means and the
/// co-moments `m2[i][i]`, `m2[j][j]` and `m2[i][j]`.
pub fn compare(
    count: f64,
    mean_i: f64,
    mean_j: f64,
    m2_ii: f64,
    m2_jj: f64,
    m2_ij: f64,
) -> Comparison {
    let mean = mean_i - mean_j;
    if count < 2.0 {
        return Comparison { mean, standard_error: None };
    }
    let variance = ((m2_ii + m2_jj - 2.0 * m2_ij) / (count - 1.0)).max(0.0);
    Comparison { mean, standard_error: Some((variance / count).sqrt()) }
}

/// `contrast(s, weights)`: the weighted sum of the arms' means (an arm
/// without a weight counts 0), and its standard error from the
/// co-moments; None below 2 samples.
pub fn contrast(count: f64, mean: &[f64], m2: &[Vec<f64>], weights: &[f64]) -> Comparison {
    let at = |i: usize| weights.get(i).copied().unwrap_or(0.0);
    let total = mean.iter().enumerate().map(|(i, m)| at(i) * m).sum();
    if count < 2.0 {
        return Comparison { mean: total, standard_error: None };
    }
    let mut sum = 0.0;
    for (i, row) in m2.iter().enumerate() {
        for (j, v) in row.iter().enumerate() {
            sum += at(i) * at(j) * v;
        }
    }
    let variance = (sum / (count - 1.0)).max(0.0);
    Comparison { mean: total, standard_error: Some((variance / count).sqrt()) }
}

/// One arm of one sampled career, in progress.
struct ArmCareer {
    state: State,
    time: f64,
    /// When the career ends: the horizon, later by the days Health kicks add.
    end: f64,
    total: f64,
    step: i32,
    path: Vec<f64>,
}

/// A batch of sampled careers, run a few transitions at a time (`step`),
/// over one or more models of the same subject (each a plan's company,
/// coworkers and tools): every arm of every model on the same random
/// numbers, its stats over all their arms in order.
pub struct Batch {
    seed: i32,
    /// The first pair.
    pub start: f64,
    /// The pair after the last.
    end_pair: f64,
    /// The pair being run.
    current_pair: f64,
    /// The model being run, and its arm (an index into `Model::arms`).
    current_model: usize,
    current_arm: usize,
    /// That arm's career, kept between `step` calls.
    arm_career: Option<ArmCareer>,
    /// The chart's days: the horizon's, begun. A career a Health kick
    /// lengthens runs on past them.
    days: usize,
    /// The current pair's totals and paths, by arm so far.
    totals: Vec<f64>,
    paths: Vec<Vec<f64>>,
    pub stats: Stats,
    pub decisions: f64,
    pub candidates: f64,
    pub transitions: f64,
    pub rerolls: f64,
}

/// Draw `u` (0 to 1) spread evenly over `ranges` (`(lo, hi)` pairs): the
/// first card's draw kept to the outcomes there.
fn kept_draw(u: f64, ranges: &[f64]) -> f64 {
    let total: f64 = ranges.chunks(2).map(|x| x[1] - x[0]).sum();
    let mut x = u * total;
    for w in ranges.chunks(2) {
        let len = w[1] - w[0];
        if x < len {
            return w[0] + x;
        }
        x -= len;
    }
    ranges[ranges.len() - 1] - 1e-12
}

fn is_integer(x: f64) -> bool {
    x.is_finite() && x.trunc() == x
}

impl Batch {
    pub fn new(
        models: &[&Model],
        seed: f64,
        start: f64,
        count: f64,
    ) -> Result<Batch, &'static str> {
        if models.is_empty()
            || !is_integer(count)
            || count < 1.0
            || !is_integer(seed)
            || !(f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(&seed)
            || !is_integer(start)
            || start < 0.0
        {
            return Err("Invalid batch");
        }
        let horizon = models.iter().map(|m| m.horizon).fold(f64::NEG_INFINITY, f64::max);
        let days = (horizon - EPSILON).ceil() as usize;
        let arms = models.iter().map(|m| m.arms.len()).sum();
        Ok(Batch {
            seed: seed as i32,
            start,
            end_pair: start + count,
            current_pair: start,
            current_model: 0,
            current_arm: 0,
            arm_career: None,
            days,
            totals: Vec::new(),
            paths: Vec::new(),
            stats: Stats::new(arms, days),
            decisions: 0.0,
            candidates: 0.0,
            transitions: 0.0,
            rerolls: 0.0,
        })
    }

    pub fn completed(&self) -> f64 {
        self.current_pair - self.start
    }

    /// How far the batch has got.
    pub fn progress(&self) -> Progress {
        Progress {
            completed: self.completed(),
            decisions: self.decisions,
            candidates: self.candidates,
            transitions: self.transitions,
        }
    }

    #[inline]
    fn random(&self, step: i32, purpose: i32) -> f64 {
        random_from_int32s(self.seed, self.current_pair as i64 as i32, step, purpose)
    }

    /// Picks from a hand: the highest score, a Reroll worth more redraws.
    fn decide(
        &mut self,
        model: &mut Model,
        state: State,
        time: f64,
        step: i32,
        first_roll: u32,
    ) -> Result<State, &'static str> {
        self.decisions += 1.0;
        let mut roll = first_roll;
        loop {
            let hand = model.hand(&state, |purpose| self.random(step, 10 * roll as i32 + purpose));
            let mut best: Option<&Card> = None;
            let mut value = f64::NEG_INFINITY;
            for place in &hand.cards {
                let card = &hand.pool.cards.0[place.rarity][place.index].card;
                if card.kind == Kind::Reroll && roll >= MAX_REROLLS {
                    continue;
                }
                let key = hand.pool.keys[place.rarity][place.index].key;
                let Some(score) = model.score(&state, card, key, time) else {
                    continue;
                };
                if !score.is_finite() {
                    return Err("Non-finite policy score");
                }
                self.candidates += 1.0;
                if score > value {
                    value = score;
                    best = Some(card);
                }
            }
            let Some(best) = best else { return Ok(state) };
            if best.kind == Kind::Reroll {
                self.rerolls += 1.0;
                roll += 1;
                continue;
            }
            return model.apply(&state, best, self.random(step, 999));
        }
    }

    /// Runs up to `budget` transitions; true once the batch is done.
    /// `models` are the ones the batch was made for, in the same order.
    pub fn step(
        &mut self,
        models: &mut [&mut Model],
        mut budget: u32,
    ) -> Result<bool, &'static str> {
        loop {
            let model = &mut *models[self.current_model];
            let mut arm = match self.arm_career.take() {
                Some(arm) => arm,
                None => {
                    if self.current_pair >= self.end_pair {
                        return Ok(true);
                    }
                    let card = model.arms[self.current_arm].clone();
                    let mut state = model.subject.clone();
                    match &card {
                        Some(c) if c.kind == Kind::Reroll => {
                            state = self.decide(model, state, 0.0, 0, 1)?
                        }
                        Some(c) => {
                            let draw = self.random(0, 999);
                            let draw = match &model.arm_draws[self.current_arm] {
                                Some(ranges) => kept_draw(draw, ranges),
                                None => draw,
                            };
                            state = model.apply(&state, c, draw)?
                        }
                        // Taking nothing still uses up the hand, and with it
                        // a boost it was dealt with, as every card does.
                        None if state.employee.training_boost => state = state.boosted(false),
                        None => {}
                    }
                    let end = project::working_days(&state.record);
                    ArmCareer {
                        state,
                        time: 0.0,
                        end,
                        total: 0.0,
                        step: 0,
                        path: vec![0.0; self.days],
                    }
                }
            };
            // Days past the horizon (a Health kick's) land on the curve's last day.
            while arm.time < arm.end - EPSILON {
                if budget == 0 {
                    self.arm_career = Some(arm);
                    return Ok(false);
                }
                let opportunity = if arm.state.record.potential_left.is_some_and(|left| left > 0.0)
                {
                    snap(model.next(&arm.state, arm.time))
                } else {
                    f64::INFINITY
                };
                if opportunity <= arm.time {
                    return Err("Training opportunities must move forward");
                }
                let to = opportunity.min(snap((arm.time + EPSILON).floor() + 1.0)).min(arm.end);
                let (state, profit) = model.advance(&arm.state, arm.time, to);
                if !profit.is_finite() {
                    return Err("Non-finite career profit");
                }
                arm.total += profit;
                arm.state = state;
                arm.time = to;
                self.transitions += 1.0;
                if (arm.time - arm.time.round()).abs() < EPSILON || arm.time >= arm.end - EPSILON {
                    let day = (arm.time - EPSILON).ceil() - 1.0;
                    if day >= 0.0 && (day as usize) < arm.path.len() {
                        arm.path[day as usize] = arm.total;
                    }
                }
                if arm.time == opportunity
                    && arm.time < arm.end - EPSILON
                    && arm.state.record.potential_left.is_some_and(|left| left > 0.0)
                {
                    arm.step += 1;
                    let cost = model.energy_cost(arm.time);
                    if !cost.is_finite() || cost < 0.0 {
                        return Err("Invalid energy cost");
                    }
                    if let Some(dealt) = model.draw(&arm.state, cost) {
                        arm.total -= cost;
                        let before = project::working_days(&dealt.record);
                        arm.state = self.decide(model, dealt, arm.time, arm.step, 0)?;
                        arm.end += project::working_days(&arm.state.record) - before;
                    }
                }
                budget -= 1;
            }
            // What Study buddy points earn after the horizon lands on its
            // last day, as a Health kick's days do.
            arm.total += model.peer_tail(&arm.state);
            // Energy spent on the last day lands after its cumulative point.
            if self.days > 0 {
                arm.path[self.days - 1] = arm.total;
            }
            self.totals.push(arm.total);
            self.paths.push(arm.path);
            self.current_arm += 1;
            if self.current_arm == model.arms.len() {
                self.current_arm = 0;
                self.current_model += 1;
            }
            if self.current_model == models.len() {
                self.stats.add(&self.totals, &self.paths);
                self.totals.clear();
                self.paths.clear();
                self.current_model = 0;
                self.current_pair += 1.0;
            }
        }
    }
}

/// The subject's first card, as `rules.apply(employee, card, draw)` takes it.
pub fn apply_first(model: &mut Model, card: &Card, draw: f64) -> Result<Outcome, &'static str> {
    let subject = model.subject.clone();
    model.pick(&subject, card, draw)
}
/// `rules.next(employee, time)`.
pub fn next_first(model: &mut Model, time: f64) -> f64 {
    let subject = model.subject.clone();
    model.next(&subject, time)
}

/// The subject's first step, as `rules.advance(employee, from, to)` takes
/// it: the profit on the way and the clocks and events at `to`. Crosses as
/// `{ profit, age, tenure, employedDays, productionEvents, happiness }`,
/// each event `{ delta, hours }` (hours left).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Advanced {
    profit: f64,
    age: f64,
    tenure: f64,
    employed_days: f64,
    production_events: Vec<EventLeft>,
    happiness: Vec<EventLeft>,
}
/// A timed event and the hours it has left.
#[derive(Serialize)]
struct EventLeft {
    delta: f64,
    hours: f64,
}

/// `rules.advance(employee, from, to)` for the subject's first state; the
/// step must go forward, between finite times.
pub fn advance_first(model: &mut Model, from: f64, to: f64) -> Result<Advanced, &'static str> {
    if !(from.is_finite() && to.is_finite() && from < to) {
        return Err("A step must go forward between finite times.");
    }
    let subject = model.subject.clone();
    let (state, profit) = model.advance(&subject, from, to);
    let r = &state.record;
    let events = |list: &[TimedEvent]| {
        list.iter().map(|x| EventLeft { delta: x.delta, hours: x.hours_left }).collect()
    };
    Ok(Advanced {
        profit,
        age: r.age,
        tenure: r.tenure,
        employed_days: r.employed_days,
        production_events: events(&r.production_events),
        happiness: events(&r.happiness_events),
    })
}

/// The hand `rules.hand(employee, random)` deals the subject's first state,
/// or the state after the first card `taken` (its outcome by its draw),
/// when every draw is `draw`: its cards with their pool values.
pub fn hand_first(
    model: &mut Model,
    taken: Option<(&Card, f64)>,
    draw: f64,
) -> Result<Vec<rules::PoolCard>, &'static str> {
    let subject = model.subject.clone();
    let state = match taken {
        Some((card, pick)) => after(&subject, card, &model.pick(&subject, card, pick)?),
        None => subject,
    };
    let hand = model.hand(&state, |_| draw);
    Ok(hand.cards.iter().map(|p| hand.pool.cards.0[p.rarity][p.index].clone()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn random_in_unit_interval() {
        for (seed, pair, step, purpose) in [(1729, 0, 0, 0), (-7, 1, 2, 3), (i32::MAX, 100, 40, 10)]
        {
            let r = random_from_int32s(seed, pair, step, purpose);
            assert!((0.0..1.0).contains(&r));
        }
    }

    // Quick Study on day 0 then +1 Responsibility on day 1, against the
    // other order: on day 1 both hold the same stats and traits, with 2
    // saved specialization points against 1. Their days differ, so their
    // states must not share values.
    #[test]
    fn saved_specialization_tells_states_apart() {
        let state = |saved: Option<f64>| {
            State::new(EmployeeRecord::default(), RulesEmployee::default(), saved, 1.0)
        };
        assert_ne!(state(Some(2.0)).signature(), state(Some(1.0)).signature());
        assert_ne!(state(Some(0.0)).signature(), state(None).signature());
        assert_eq!(state(Some(20.0)).signature(), state(Some(20.0)).signature());
    }

    #[test]
    fn snapping() {
        assert_eq!(snap(2.0 + 1e-12), 2.0);
        assert_eq!(snap(2.5), 2.5);
        assert_eq!(snap(f64::INFINITY), f64::INFINITY);
    }

    // --- A one-company career to price cards in ---

    use crate::check::EmployeeCheck;
    use crate::model::Held;
    use crate::planner::Placement;
    use crate::snapshot::{Company, Employee, SavedDays, Tool as HeldTool};

    /// A subject and their coworkers in one company making grain.
    struct Setup {
        /// The subject's working days left.
        retire: f64,
        potential_left: f64,
        /// Days saved on the good, the subject's and every coworker's.
        saved: f64,
        /// Each coworker's working days left.
        peers: Vec<f64>,
        /// The hours left on the subject's hammer, if they hold one.
        tool: Option<f64>,
        /// Hours until the subject is back, and every coworker.
        away: f64,
        peers_away: f64,
        /// The days that absence gives the subject no specialization for.
        missed: f64,
        /// The subject's hammers (+20) over time, from and to in hours, as
        /// the team hands them out: none keeps their own until it runs out.
        line: Vec<(f64, f64)>,
        traits: Vec<Trait>,
        hand: Vec<Card>,
    }
    impl Default for Setup {
        fn default() -> Setup {
            Setup {
                retire: 20.0,
                potential_left: 3.0,
                saved: 20.0,
                peers: Vec::new(),
                tool: None,
                away: 0.0,
                peers_away: 0.0,
                missed: 0.0,
                line: Vec::new(),
                traits: Vec::new(),
                hand: Vec::new(),
            }
        }
    }

    fn person(id: &str, company: u32, retire: f64, setup: &Setup, traits: &[Trait]) -> Employee {
        let mut record = EmployeeRecord {
            id: project::intern(id),
            company,
            age: 30.0,
            retire_in_days: Some(retire),
            production: 10.0,
            responsibility: 2.0,
            luck: 2.0,
            potential_left: Some(setup.potential_left),
            wage: 0.0,
            employed_days: 10.0,
            tenure: 10.0,
            move_age_hours: f64::INFINITY,
            traits: traits.iter().map(|&t| TraitRecord::new(Some(t), 0)).collect(),
            ..EmployeeRecord::default()
        };
        record.update_flags();
        Employee {
            record,
            check: EmployeeCheck { id: true, finite: 0b111_1111, ..EmployeeCheck::default() },
            specializations: Some(vec![SavedDays {
                product: project::intern("grain"),
                days: setup.saved,
            }]),
            ..Employee::default()
        }
    }

    fn model_of(setup: &Setup) -> Model {
        let (snapshot, input) = snapshot_of(setup);
        Model::new(&snapshot, 0, input).expect("a valid career")
    }

    /// The careers' one-company snapshot of `setup`, and the subject.
    fn snapshot_of(setup: &Setup) -> (Snapshot, Subject) {
        let company = project::intern("c");
        let hammer = project::intern("hammer");
        let mut subject = person("s", company, setup.retire, setup, &setup.traits);
        subject.record.away_hours = setup.away;
        subject.record.missed_days = setup.missed;
        let mut tools = Vec::new();
        if let Some(hours) = setup.tool {
            subject.equipped = project::intern("t");
            subject.has_tool = true;
            tools.push(HeldTool {
                id: project::intern("t"),
                tool: project::Tool { tool_type: hammer, bonus: 20.0, hours },
                holder: subject.record.id,
            });
        }
        let mut employees = vec![subject];
        for (i, &days) in setup.peers.iter().enumerate() {
            let mut peer = person(&format!("p{i}"), company, days, setup, &[]);
            peer.record.away_hours = setup.peers_away;
            employees.push(peer);
        }
        let snapshot = Snapshot {
            days: 30.0,
            days_integer: true,
            pp_value: Some(1.0),
            companies: vec![Company {
                record: CompanyRecord {
                    id: company,
                    product: project::intern("grain"),
                    product_text: Some(Rc::from("grain")),
                    item_type_text: Some(Rc::from("raw")),
                    tool_type: hammer,
                    margin: 1.0,
                    capacity: 4.0,
                    ..CompanyRecord::default()
                },
                item_type: project::intern("raw"),
                capacity: 4.0,
                switched_age_hours: f64::INFINITY,
                has_id: true,
                valid_numbers: 15,
                ..Company::default()
            }],
            employees,
            tools,
            ..Snapshot::default()
        };
        let held: Vec<Held> =
            setup.traits.iter().map(|&t| Held { code: Code::Known(t), arg: None }).collect();
        let employee = RulesEmployee {
            age: 30.0,
            retire_in_days: Some(setup.retire),
            production: 10.0,
            responsibility: 2.0,
            luck: 2.0,
            specialization: setup.saved,
            potential_left: setup.potential_left,
            wage: Some(0.0),
            traits: Some(Rc::from(held)),
            away_hours: setup.away,
            missed_days: setup.missed,
            ..RulesEmployee::default()
        };
        let input = Subject {
            employee,
            energy_value: None,
            hand: setup.hand.iter().cloned().map(Some).collect(),
            draws: Vec::new(),
            planned: false,
            tools: if setup.line.is_empty() {
                Vec::new()
            } else {
                let spans = setup.line.iter().map(|&(from, to)| ToolSpan {
                    tool_type: "hammer".into(),
                    bonus: 20.0,
                    from,
                    to,
                });
                vec![ToolLine { employee: "s".into(), spans: spans.collect() }]
            },
        };
        (snapshot, input)
    }

    /// The one outcome of a sure card.
    fn sure(model: &mut Model, state: &State, card: &Card) -> State {
        let outcomes = model.outcomes(state, card);
        assert_eq!(outcomes.len(), 1);
        after(state, card, &outcomes[0])
    }

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() <= 1e-9 * a.abs().max(b.abs()).max(1.0)
    }

    fn lasting_of(model: &mut Model, state: &State, card: &Card) -> f64 {
        model.lasting(state, card, card_key(card)).expect("a card that can be taken")
    }

    // A drill or a Health kick taken with half a day left counts that half
    // day once: what the 24 hours projected hold is all there is.
    #[test]
    fn a_part_day_left_counts_once() {
        let drill = Card::drill(crate::cards::Stat::Production, 1.0);
        let kick = Card { delta: 1.0, ..Card::new(Kind::HealthKick) };
        for (retire, at) in [(0.5, 0.0), (1.0, 0.5), (2.0, 0.0), (2.5, 0.0)] {
            let mut model = model_of(&Setup { retire, ..Setup::default() });
            let start = model.subject.clone();
            // A Trainer's second training of a day decides half a day in.
            let state = if at > 0.0 { shifted(&start, 0.0, at) } else { start };
            let days = retire - at;
            let next = sure(&mut model, &state, &drill);
            let actual = model.project(&next, days) - model.project(&state, days);
            assert!(actual > 0.0);
            assert!(close(lasting_of(&mut model, &state, &drill), actual), "drill at {days}");
            let longer = sure(&mut model, &state, &kick);
            let actual = model.project(&longer, days + 1.0) - model.project(&state, days);
            assert!(close(lasting_of(&mut model, &state, &kick), actual), "kick at {days}");
        }
    }

    // A card counts the hours the subject works: none before they are back,
    // in a part of a day too, and all of them after. Quick study doubles the
    // points of the days worked only: none on a day the absence misses.
    #[test]
    fn a_card_earns_from_the_return() {
        let drill = Card::drill(crate::cards::Stat::Production, 1.0);
        let study = Card::with_code(Kind::Habit, Code::Known(Trait::QuickStudy));
        for (retire, away, missed) in [
            (1.0, 6.0, 0.0),
            (2.0, 30.0, 0.0),
            (10.0, 6.0, 0.0),
            (10.0, 6.0, -1.0),
            (10.0, 24.0, 0.0),
            (10.0, 47.0, 0.0),
            (10.0, 47.0, 1.0),
        ] {
            for (card, saved) in [(&drill, 20.0), (&study, 10.0)] {
                let setup = Setup { retire, away, missed, saved, ..Setup::default() };
                let mut model = model_of(&setup);
                let state = model.subject.clone();
                let next = sure(&mut model, &state, card);
                let actual = model.project(&next, retire) - model.project(&state, retire);
                let value = lasting_of(&mut model, &state, card);
                assert!(close(value, actual), "{retire} days, away {away}: {value}, not {actual}");
                if saved == 20.0 {
                    // +1 Production is 1/4 an hour, at +26%.
                    assert!(close(value, 1.26 / 4.0 * (retire * 24.0 - away)));
                }
            }
        }
    }

    // A Foreman's +9 happiness is worth something only while the coworker it
    // cheers up works: their return is a day the card's worth changes on.
    #[test]
    fn a_card_for_coworkers_earns_from_their_return() {
        let foreman = Card::with_code(Kind::Habit, Code::Known(Trait::Foreman));
        for away in [6.0, 24.0, 40.0] {
            let setup =
                Setup { retire: 10.0, peers: vec![30.0], peers_away: away, ..Setup::default() };
            let mut model = model_of(&setup);
            let state = model.subject.clone();
            // 10 / 4 an hour, 9% of it more.
            let value = lasting_of(&mut model, &state, &foreman);
            assert!(close(value, 10.0 / 4.0 * 0.09 * (240.0 - away)), "away {away}: {value}");
        }
    }

    // Day by day a career makes what one projection of the same days does:
    // an absence and an unworn tool count down once, the subject's and a
    // coworker's, and nobody is away again after.
    #[test]
    fn an_absence_counts_down_once() {
        for (away, peers_away) in [(30.0, 0.0), (0.0, 30.0), (6.0, 30.0)] {
            let setup =
                Setup { away, peers_away, peers: vec![30.0], tool: Some(10.0), ..Setup::default() };
            let mut model = model_of(&setup);
            let start = model.subject.clone();
            let whole = model.project(&start, 4.0);
            let (mut state, mut total) = (start, 0.0);
            for (from, to) in [(0.0, 0.5), (0.5, 1.0), (1.0, 2.0), (2.0, 3.0), (3.0, 4.0)] {
                let (next, profit) = model.advance(&state, from, to);
                (state, total) = (next, total + profit);
            }
            assert!(close(total, whole), "{total} in steps, {whole} at once");
            assert_eq!(state.record.away_hours, 0.0);
            // The rules price the state with the same hours left.
            let start = model.subject.clone();
            let (next, _) = model.advance(&start, 0.0, 0.5);
            assert_eq!(start.employee.away_hours, away);
            assert_eq!(next.employee.away_hours, (away - 12.0).max(0.0));
            // Each at +26% of 10 / 4 an hour for the hours worked, and +20%
            // for the 10 hours the tool lasts.
            let hours = 2.0 * 96.0 - away - peers_away;
            assert!(close(whole, 10.0 / 4.0 * (1.26 * hours + 0.20 * 10.0)), "{whole}");
        }
    }

    // The days missed come off the specialization once, as the return is
    // passed: none on the days away, a point each day worked after, and a
    // point saved up to 20 stays. The steps don't matter, and the rules
    // price the state with the days still to miss.
    #[test]
    fn the_days_missed_come_off_once() {
        // Away for 47 hours, one UTC day whole; for 6, back before today's.
        let cases = [
            (47.0, 1.0, 10.0, [10.0, 11.0, 12.0]),
            (47.0, 0.0, 10.0, [10.0, 12.0, 13.0]),
            (6.0, -1.0, 10.0, [12.0, 13.0, 14.0]),
            (47.0, 1.0, 20.0, [20.0, 20.0, 20.0]),
        ];
        for (away, missed, saved, days) in cases {
            for step in [0.25, 0.5, 1.0] {
                let model = model_of(&Setup { away, missed, saved, ..Setup::default() });
                let mut state = model.subject.clone();
                let mut at = 0.0;
                while at < 3.0 {
                    state = shifted(&state, at, at + step);
                    at += step;
                    if at == at.floor() {
                        let want = days[at as usize - 1];
                        assert_eq!(state.specialization, Some(want), "{away} h, day {at}");
                    }
                    assert_eq!(state.employee.missed_days, state.record.missed_days);
                }
                assert_eq!(state.record.missed_days, 0.0);
            }
        }
        // Twice as many with Quick Study.
        let traits = vec![Trait::QuickStudy];
        let setup = Setup { away: 47.0, missed: 1.0, saved: 10.0, traits, ..Setup::default() };
        let start = model_of(&setup).subject.clone();
        assert_eq!(shifted(&start, 0.0, 3.0).specialization, Some(14.0));
    }

    /// What a one-day Health kick adds to a career with no trainings left.
    fn extension_gain(retire: f64, peers: Vec<f64>) -> f64 {
        let kick = Card { delta: 1.0, ..Card::new(Kind::HealthKick) };
        let setup =
            Setup { retire, potential_left: 0.0, peers, hand: vec![kick], ..Setup::default() };
        let mut model = model_of(&setup);
        assert_eq!(model.arms.len(), 2);
        let mut batch = Batch::new(&[&model], 1.0, 0.0, 1.0).unwrap();
        assert!(batch.step(&mut [&mut model], 1000).unwrap());
        batch.stats.mean[1] - batch.stats.mean[0]
    }

    // Past the horizon a step counts the subject's part of the company's
    // day: a coworker who retired at the horizon takes nothing from it.
    #[test]
    fn health_kick_past_a_retired_coworker() {
        for retire in [0.5, 1.0, 1.25] {
            let alone = extension_gain(retire, vec![]);
            assert!(alone > 0.0);
            let with = extension_gain(retire, vec![retire]);
            assert!(close(with, alone), "{retire}: {with} against {alone}");
        }
    }

    // Careers of two models in one batch: each arm's totals as its own
    // model's batch gives them, every arm on the same random numbers, and a
    // contrast of two arms is their paired comparison.
    #[test]
    fn a_batch_over_two_models_keeps_each_ones_careers() {
        let drill = Card::drill(crate::cards::Stat::Production, 1.0);
        let one = Setup { retire: 30.0, hand: vec![drill.clone()], ..Setup::default() };
        let two = Setup { retire: 30.0, peers: vec![10.0], hand: vec![drill], ..Setup::default() };
        let run = |models: &mut [&mut Model]| {
            let refs: Vec<&Model> = models.iter().map(|m| &**m).collect();
            let mut batch = Batch::new(&refs, 7.0, 3.0, 5.0).unwrap();
            while !batch.step(models, 1000).unwrap() {}
            batch.stats
        };
        let (mut a, mut b) = (model_of(&one), model_of(&two));
        let alone_a = run(&mut [&mut a]);
        let alone_b = run(&mut [&mut b]);
        let (mut a, mut b) = (model_of(&one), model_of(&two));
        let both = run(&mut [&mut a, &mut b]);
        assert_eq!(both.mean, [alone_a.mean.clone(), alone_b.mean.clone()].concat());
        assert_eq!(both.m2[1][1], alone_a.m2[1][1]);
        assert_eq!(both.m2[3][3], alone_b.m2[1][1]);
        let paired = compare(
            both.count,
            both.mean[1],
            both.mean[3],
            both.m2[1][1],
            both.m2[3][3],
            both.m2[1][3],
        );
        let weighed = contrast(both.count, &both.mean, &both.m2, &[0.0, 1.0, 0.0, -1.0]);
        assert_eq!(weighed.mean, paired.mean);
        assert!(close(weighed.standard_error.unwrap(), paired.standard_error.unwrap()));
    }

    // A first draw kept to ranges spreads evenly over them; the whole range
    // leaves it as it is.
    #[test]
    fn a_kept_draw_spreads_over_its_ranges() {
        assert_eq!(kept_draw(0.37, &[0.0, 1.0]), 0.37);
        assert!(close(kept_draw(0.25, &[0.2, 0.4]), 0.25));
        assert!(close(kept_draw(0.75, &[0.0, 0.1, 0.5, 0.6]), 0.55));
        for u in [0.0, 0.3, 0.999999] {
            let x = kept_draw(u, &[0.1, 0.2, 0.7, 0.9]);
            assert!((0.1..0.2).contains(&x) || (0.7..0.9).contains(&x), "{u}: {x}");
        }
    }

    /// A drill's career gain with no training after it.
    fn last_drill_gain(setup: Setup) -> f64 {
        let drill = Card::drill(crate::cards::Stat::Production, 1.0);
        let setup = Setup { potential_left: 0.0, hand: vec![drill], ..setup };
        let mut model = model_of(&setup);
        let mut batch = Batch::new(&[&model], 1.0, 0.0, 1.0).unwrap();
        assert!(batch.step(&mut [&mut model], 1000).unwrap());
        batch.stats.mean[1] - batch.stats.mean[0]
    }

    // A hammer that runs out on day 2, followed by another the team frees
    // then, keeps the drill equipped all career, as one that never runs
    // out does; without the second it helps on 2 days only.
    #[test]
    fn a_tool_handed_on_keeps_a_drill_equipped() {
        let handed =
            Setup { tool: Some(48.0), line: vec![(0.0, 48.0), (48.0, 960.0)], ..Setup::default() };
        let handed = last_drill_gain(handed);
        let lasting = last_drill_gain(Setup { tool: Some(960.0), ..Setup::default() });
        let bare = last_drill_gain(Setup { tool: Some(48.0), ..Setup::default() });
        assert!(close(handed, lasting), "{handed} against {lasting}");
        assert!(handed > bare);
        // A tool handed on later in the career counts from then on.
        let late =
            Setup { tool: Some(48.0), line: vec![(0.0, 48.0), (240.0, 960.0)], ..Setup::default() };
        let late = last_drill_gain(late);
        assert!(bare < late && late < handed);
    }

    // The tool a coworker in another company leaves when they retire on
    // day 2 goes to the subject, whose own runs out then.
    #[test]
    fn a_retired_coworkers_tool_goes_to_one_whose_tool_ran_out() {
        let (mut snapshot, _) = snapshot_of(&Setup { tool: Some(48.0), ..Setup::default() });
        let other = project::intern("d");
        let mut company = snapshot.companies[0].clone();
        company.record.id = other;
        snapshot.companies.push(company);
        let mut peer = person("p", other, 2.0, &Setup::default(), &[]);
        peer.equipped = project::intern("u");
        peer.has_tool = true;
        let hammer = project::intern("hammer");
        snapshot.tools.push(HeldTool {
            id: peer.equipped,
            tool: project::Tool { tool_type: hammer, bonus: 30.0, hours: 1000.0 },
            holder: peer.record.id,
        });
        snapshot.employees.push(peer);
        let placements = [
            Placement { company: Some(0), tool: Some(0) },
            Placement { company: Some(1), tool: Some(1) },
        ];
        let lines = Env::new(Plan::new(&snapshot)).tool_lines(&placements);
        let subject = lines[0].as_ref().expect("a planned subject");
        assert_eq!(subject.len(), 2);
        let handed = subject[1];
        // Until the subject retires on day 20.
        assert_eq!((handed.bonus, handed.from, handed.to), (30.0, 48.0, 480.0));
        let peer = lines[1].as_ref().expect("a planned coworker");
        assert_eq!((peer.len(), peer[0].to), (1, 48.0));
        let line = ToolLine::of(&snapshot, lines);
        assert_eq!(line[0].spans[1].tool_type, "hammer");
    }

    // A hammer that runs out on day 2 of 20 helps a drill on 2 days, not 20.
    #[test]
    fn a_tool_running_out_cuts_the_days() {
        let drill = Card::drill(crate::cards::Stat::Production, 1.0);
        for peers in [vec![], vec![2.0]] {
            let mut model = model_of(&Setup { tool: Some(48.0), peers, ..Setup::default() });
            let state = model.subject.clone();
            let next = sure(&mut model, &state, &drill);
            let equipped = model.project_at(&next, 0.0, 1.0) - model.project_at(&state, 0.0, 1.0);
            let bare = model.project_at(&next, 2.0, 1.0) - model.project_at(&state, 2.0, 1.0);
            assert!(equipped > bare);
            let actual = equipped * 2.0 + bare * 18.0;
            assert!(close(lasting_of(&mut model, &state, &drill), actual));
            assert_eq!(model.stretches(&state).map_or(0, |x| x.len()), 2);
        }
    }

    // What a Study buddy gave a coworker is theirs whatever the subject
    // saves: Quick study is worth the same beside them.
    #[test]
    fn quick_study_beside_a_taught_coworker() {
        let habit = Card::with_code(Kind::Habit, Code::Known(Trait::QuickStudy));
        let gain = |points: f64| {
            let setup = Setup { saved: 0.0, peers: vec![20.0], ..Setup::default() };
            let mut model = model_of(&setup);
            let mut state = model.subject.clone();
            if points > 0.0 {
                let coworker = project::intern("p0");
                state.peer_gains = Rc::new([(coworker, Stat::Production, points)]);
            }
            lasting_of(&mut model, &state, &habit)
        };
        assert!(gain(0.0) > 0.0);
        assert!((gain(3.0) - gain(0.0)).abs() <= 1e-6 * gain(0.0), "{} {}", gain(3.0), gain(0.0));
    }

    // Quick study's faster specialization, against the days projected one
    // by one with and without it.
    #[test]
    fn quick_study_counts_its_later_days() {
        let habit = Card::with_code(Kind::Habit, Code::Known(Trait::QuickStudy));
        let gain = |saved: f64, retire: f64| {
            let mut model = model_of(&Setup { saved, retire, ..Setup::default() });
            let state = model.subject.clone();
            let next = sure(&mut model, &state, &habit);
            let mut actual = 0.0;
            let mut day = 0.0;
            while day < retire {
                let length = (retire - day).min(1.0);
                actual += model.project(&shifted(&next, 0.0, day), length)
                    - model.project(&shifted(&state, 0.0, day), length);
                day += 1.0;
            }
            (lasting_of(&mut model, &state, &habit), actual)
        };
        let (lasting, actual) = gain(0.0, 20.0);
        assert!(actual > 0.0);
        assert!((lasting - actual).abs() <= 1e-6 * actual, "{lasting} against {actual}");
        for (saved, retire) in [(20.0, 20.0), (0.0, 1.0)] {
            let (lasting, actual) = gain(saved, retire);
            assert!(close(lasting, 0.0) && close(actual, 0.0), "{lasting} {actual}");
        }
    }

    // The plain hand prices a Cram as a fresh hand does: less the training
    // it gives up, at the plain hand's own value.
    #[test]
    fn the_plain_hand_charges_cram() {
        let mut model = model_of(&Setup { potential_left: 1.0, ..Setup::default() });
        let state = model.subject.clone();
        let plain = model.plain_hand(&state);
        let cost = model.cram_cost(&state, state.elapsed, true);
        assert!(cost > 0.0);
        let pool = model.card_pool(&state);
        let odds = model.rarity_odds(&state);
        let mut crams = 0.0;
        let mut sum = 0.0;
        for &RarityOdds { rarity, probability } in odds.iter() {
            let mut groups = Vec::new();
            for places in &pool.groups[rarity] {
                let mut values = Vec::new();
                for &i in places {
                    let card = &pool.cards.0[rarity][i].card;
                    let keys = &pool.keys[rarity][i];
                    match card.kind {
                        Kind::Reroll => {}
                        Kind::Cram => {
                            crams += probability;
                            values.push(model.lasting(&state, card, keys.key).unwrap() - cost);
                        }
                        _ => values.push(model.estimate(&state, card, keys)),
                    }
                }
                groups.push(values);
            }
            sum += probability * rules::expected_best(&groups, CFG.hand_size);
        }
        assert!(crams > 0.0);
        assert!(close(plain, sum), "{plain} against {sum}");
    }

    // --- An employee alone in their company ---

    use crate::project::{intern, string};

    /// One employee alone in a grain company, `days` working days left,
    /// with `potential` trainings left, energy worth nothing elsewhere, and
    /// the next hand boosted if `boost`.
    fn lone(potential: f64, days: f64, boost: bool) -> Model {
        let grain = intern("grain");
        let record = CompanyRecord {
            id: intern("c"),
            product: grain,
            product_text: string(grain),
            item_type_text: Some(Rc::from("raw")),
            tool_type: crate::pricing::tool_type_of("grain").map_or(0, intern),
            margin: 0.5,
            capacity: 1.0,
            ..Default::default()
        };
        let company = Company {
            record,
            item_type: intern("raw"),
            capacity: 1.0,
            has_id: true,
            valid_numbers: 0b1111,
            ..Default::default()
        };
        let record = EmployeeRecord {
            id: intern("e"),
            company: intern("c"),
            age: 30.0,
            retire_in_days: Some(days),
            production: 20.0,
            responsibility: 2.0,
            luck: 2.0,
            potential_left: Some(potential),
            wage: 1.0,
            tenure: 10.0,
            employed_days: 10.0,
            ..Default::default()
        };
        let check = EmployeeCheck { id: true, finite: 0x7f, ..Default::default() };
        let employee = Employee { record, check, potential_max: Some(10.0), ..Default::default() };
        let snapshot = Snapshot {
            days,
            pp_value: Some(1.0),
            companies: vec![company],
            employees: vec![employee],
            ..Default::default()
        };
        let subject = RulesEmployee {
            retire_in_days: Some(days),
            production: 20.0,
            responsibility: 2.0,
            luck: 2.0,
            potential_left: potential,
            potential_max: Some(10.0),
            wage: Some(1.0),
            traits: Some(Rc::new([])),
            training_boost: boost,
            ..Default::default()
        };
        let input = Subject {
            employee: subject,
            energy_value: None,
            hand: Vec::new(),
            draws: Vec::new(),
            planned: false,
            tools: Vec::new(),
        };
        Model::new(&snapshot, 0, input).expect("a model")
    }

    fn near(a: f64, b: f64) {
        assert!((a - b).abs() <= 1e-12 * b.abs().max(1.0), "{a} is not {b}");
    }

    // With one training left, the hand the draw deals can hold neither Cram
    // nor Double down: whether the energy is spent goes by that hand.
    #[test]
    fn a_draw_is_worth_its_energy_by_the_hand_it_deals() {
        let mut cold = lone(1.0, 60.0, false);
        let dealt = cold.subject.trained();
        let last = cold.fresh_hand(&dealt);
        let reference = cold.reference(&dealt);
        let mut other = lone(1.0, 60.0, false);
        let subject = other.subject.clone();
        let with_more = other.fresh_hand(&subject);
        assert!(reference < last.min(with_more) && last != with_more);
        let between = (last + with_more) / 2.0;
        let mut model = lone(1.0, 60.0, false);
        let subject = model.subject.clone();
        assert_eq!(model.draw(&subject, between).is_some(), last > between);
        // Taken: one training spent; skipped: none.
        let mut model = lone(1.0, 60.0, false);
        let taken = model.draw(&subject, (reference + last.min(with_more)) / 2.0).expect("a draw");
        assert_eq!(taken.record.potential_left, Some(0.0));
        assert_eq!(taken.employee.potential_left, 0.0);
        assert!(model.draw(&subject, last.max(with_more) + 1.0).is_none());
        assert_eq!(subject.record.potential_left, Some(1.0));
    }

    // With two trainings left, the hand a draw deals is valued with the one
    // left after it, also once the draw has been weighed.
    #[test]
    fn a_hand_after_a_draw_is_valued_with_the_trainings_then_left() {
        let mut cold = lone(2.0, 60.0, false);
        let dealt = cold.subject.trained();
        let expected = cold.fresh_hand(&dealt);
        let reference = cold.reference(&dealt);
        let mut model = lone(2.0, 60.0, false);
        let subject = model.subject.clone();
        // Above the reference: the draw is weighed by the average hand.
        let dealt = model.draw(&subject, (reference + expected) / 2.0).expect("a draw");
        let reroll = Card::new(Kind::Reroll);
        near(model.score(&dealt, &reroll, card_key(&reroll), 0.0).expect("a Reroll"), expected);
    }

    // The trainings a Second Wind adds and the one Cram takes come after
    // this hand, whose card uses up a boost held: they are ordinary hands.
    // A Reroll deals this hand again, boost and all.
    #[test]
    fn later_hands_come_without_the_boost_this_one_uses_up() {
        let wind = Card { gain: 2.0, ..Card::new(Kind::SecondWind) };
        for plain in [false, true] {
            let mut boosted = lone(1.0, 60.0, true);
            let mut ordinary = lone(1.0, 60.0, false);
            let (b, o) = (boosted.subject.clone(), ordinary.subject.clone());
            let added = ordinary.second_wind_value(&o, &wind, 0.0, plain);
            assert!(added > 0.0);
            near(boosted.second_wind_value(&b, &wind, 0.0, plain), added);
            let lost = ordinary.cram_cost(&o, 0.0, plain);
            assert!(lost > 0.0);
            near(boosted.cram_cost(&b, 0.0, plain), lost);
        }
        let mut boosted = lone(1.0, 60.0, true);
        let mut ordinary = lone(1.0, 60.0, false);
        let (b, o) = (boosted.subject.clone(), ordinary.subject.clone());
        let reroll = Card::new(Kind::Reroll);
        let again = boosted.score(&b, &reroll, card_key(&reroll), 0.0).expect("a Reroll");
        near(again, boosted.fresh_hand(&b));
        assert!(again > ordinary.fresh_hand(&o));
    }
}
