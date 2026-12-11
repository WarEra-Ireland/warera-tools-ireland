//! The EmployeeCore rules: wage, Luck odds, trait values, card outcomes,
//! card values, pools and training outlooks. A camelCase name at the head
//! of a rule's doc (`cardValue`) is the rule's name in `EmployeeCore` when
//! the facade exposes it.
//!
//! Inputs arrive decoded with their defaults applied (model.rs), so every
//! rule reads the same employee and context. Locals are short: `e` the
//! employee, `ctx` the context, `c` the card.
//!
//! Money unit: points of production at the market value of a point (V);
//! see the header of js/employee-core.js.

use crate::cards::{Stat, numeric_cards};
use crate::cfg::{CFG, Rarity};
use crate::hourly::{HourlyEffects, StatArgument, has_hourly, hourly, own_luck};
use crate::model::{Card, Code, Context, Energy, Held, Kind, Peer, RulesEmployee, Situation};
use crate::snapshot::Truthy;
use crate::sort::sort_numbers;
use crate::traits::{ArgumentKind, CONFLICTS, Polarity, Priced, Rule, TRAITS, Trait};
use serde::ser::{SerializeMap, SerializeStruct};
use serde::{Deserialize, Serialize, Serializer};
use std::cell::{Cell, RefCell};
use std::convert::Infallible;
use std::rc::Rc;
use wasm_bindgen::JsCast;
use wasm_bindgen::prelude::*;

// --- The wage and the working life ---

/// `workingDays`.
pub fn working_days(e: &RulesEmployee) -> f64 {
    e.retire_in_days.unwrap_or(CFG.retire_age - e.age).max(0.0)
}
pub fn hours_left(e: &RulesEmployee) -> f64 {
    working_days(e) * 24.0
}
/// `paidProduction`: the Production the wage is paid on, never below 1.
pub fn paid_production(e: &RulesEmployee) -> f64 {
    (e.production + if crate::cfg::trait_production_paid() { e.trait_production } else { 0.0 })
        .max(1.0)
}
/// Output points per hour before bonuses.
pub fn points_per_hour(e: &RulesEmployee) -> f64 {
    (e.production + e.trait_production + e.extra_production) / CFG.output_divisor
}
/// The paid points per hour.
pub fn paid_points_per_hour(e: &RulesEmployee) -> f64 {
    paid_production(e) / CFG.output_divisor
}
/// Hourly wage, in PP.
pub fn wage_pp(e: &RulesEmployee) -> f64 {
    paid_points_per_hour(e) * e.wage_expectation
}

/// Traits whose Production isn't paid: they compare the employee with coworkers.
fn unpaid_production(t: Trait) -> bool {
    matches!(t, Trait::Rival | Trait::Mentor)
}

/// `careerBonus`: the average bonus over the working days left.
pub fn career_bonus(e: &RulesEmployee, rate: f64) -> f64 {
    let days = working_days(e);
    let mut events = 0.0;
    for event in e.events.iter() {
        let share =
            if days != 0.0 { (event.hours_left.max(0.0) / (days * 24.0)).min(1.0) } else { 0.0 };
        events += event.delta / 100.0 * (share - 1.0);
    }
    let bonus = e.bonus + events;
    let room = (CFG.specialization_max - e.specialization).max(0.0);
    if days == 0.0 || room == 0.0 {
        return bonus;
    }
    let mut extra = 0.0;
    let mut k = 0.0;
    while k < days {
        extra += room.min(k * rate);
        k += 1.0;
    }
    bonus + extra / days / 100.0
}

/// `marginPerPoint`.
pub fn margin_per_point(e: &RulesEmployee, ctx: &Context) -> f64 {
    (1.0 + career_bonus(e, 1.0)) * ctx.sell_ratio - e.wage_expectation
}
/// `hourlyProfit`.
pub fn hourly_profit(e: &RulesEmployee, ctx: &Context) -> f64 {
    points_per_hour(e) * (1.0 + career_bonus(e, 1.0)) * ctx.sell_ratio
        - paid_points_per_hour(e) * e.wage_expectation
}

/// Happiness room below the cap; unknown happiness isn't capped.
fn happiness_room(happiness: Option<f64>) -> f64 {
    happiness.map_or(f64::INFINITY, |h| (CFG.happiness_max - h).max(0.0))
}
/// A gain of happiness, capped by the room left.
pub fn happiness_gain(n: f64, happiness: Option<f64>) -> f64 {
    if n > 0.0 { n.min(happiness_room(happiness)) } else { n }
}

/// What an employee's toolbox chance counts for, as the projection finds
/// toolboxes (`project::instant`): nothing with the storage full unless they
/// are a Salvager, double for a Scavenger.
fn toolbox_factor(e: &RulesEmployee, s: &Situation) -> f64 {
    if s.storage_full && !e.holds(Trait::Salvager) {
        0.0
    } else if e.holds(Trait::Scavenger) {
        2.0
    } else {
        1.0
    }
}
/// What the toolboxes an employee finds are worth, in PP an hour, at the Luck
/// the game reports.
pub fn hourly_loot(e: &RulesEmployee, ctx: &Context) -> f64 {
    toolbox_rate(training_luck(e)) * toolbox_factor(e, &ctx.situation) * ctx.toolbox_value
}

/// `toolboxRate`: the chance per worked hour of a toolbox, before Scavenger
/// doubles it.
pub fn toolbox_rate(luck: f64) -> f64 {
    luck.max(0.0) * CFG.toolbox_chance_per_luck
}

/// Greedy/Modest, folded into the stored wage expectation.
pub fn wage_trait_multiplier(e: &RulesEmployee) -> f64 {
    if e.holds(Trait::Greedy) {
        1.2
    } else if e.holds(Trait::Modest) {
        0.85
    } else {
        1.0
    }
}
/// `canNegotiate`: the game applies Negotiation to the base expectation.
pub fn can_negotiate(e: &RulesEmployee, drop: f64) -> bool {
    let base = e.negotiation_expectation.unwrap_or(e.wage_expectation / wage_trait_multiplier(e));
    (1000.0 * (base - drop)).round() / 1000.0 >= CFG.wage_floor
}

/// Money per hour a card adds; None when not offered.
fn hourly_gain(e: &RulesEmployee, c: &Card, ctx: &Context) -> Option<f64> {
    let sell_ratio = ctx.sell_ratio;
    Some(match c.kind {
        Kind::Negotiation | Kind::LongContract => {
            if !can_negotiate(e, c.drop) {
                return None;
            }
            paid_points_per_hour(e) * c.drop * wage_trait_multiplier(e)
        }
        Kind::Drill => match c.stat {
            Some(Stat::Production) => (c.delta / CFG.output_divisor) * margin_per_point(e, ctx),
            Some(Stat::Responsibility) => {
                let extra = happiness_gain(CFG.responsibility_happiness * c.delta, e.happiness);
                points_per_hour(e) * sell_ratio * extra * 0.01
            }
            Some(Stat::Luck) => {
                (toolbox_rate(training_luck_after(e, c.delta)) - toolbox_rate(training_luck(e)))
                    * toolbox_factor(e, &ctx.situation)
                    * ctx.toolbox_value
            }
            None => 0.0,
        },
        _ => 0.0,
    })
}

/// `energyOn`: what 10 energy earns elsewhere `day` days from now.
pub fn energy_on(energy: &Energy, day: f64) -> f64 {
    match energy {
        Energy::Number(value) => *value,
        Energy::List(list) => {
            if list.is_empty() {
                return 0.0;
            }
            let i = (day.floor().max(0.0) as usize).min(list.len() - 1);
            list[i]
        }
    }
}

/// `rarityOdds`, in `Rarity::ALL` order.
pub fn rarity_odds(luck: f64, management: f64) -> [f64; 5] {
    let w = &CFG.rarity_weights;
    let mut weights = [w.common, w.uncommon, w.rare, w.epic, w.legendary];
    let by_management = &CFG.management_shift;
    let by_luck = &CFG.luck_shift;
    let shifts = [
        (by_management.uncommon, by_luck.uncommon),
        (by_management.rare, by_luck.rare),
        (by_management.epic, by_luck.epic),
        (by_management.legendary, by_luck.legendary),
    ];
    let mut moved = 0.0;
    for (i, (per_management, per_luck)) in shifts.into_iter().enumerate() {
        let s = per_management * management.max(0.0) + per_luck * luck.max(0.0);
        weights[i + 1] += s;
        moved += s;
    }
    weights[0] = (weights[0] - moved).max(0.0);
    let total = weights.iter().fold(0.0, |a, w| a + w);
    weights.map(|w| w / total)
}

// --- Standing among coworkers ---

/// The situation's nationality fields among a set of coworkers.
#[derive(Clone, Copy)]
pub struct NationalitySituation {
    /// Whether any of them shares the nationality.
    pub same_nationality_coworkers: bool,
    /// How many other nationalities they have.
    pub other_nationalities: f64,
}

impl NationalitySituation {
    fn apply(self, s: &mut Situation) {
        s.same_nationality_coworkers = Some(self.same_nationality_coworkers);
        s.other_nationalities = self.other_nationalities;
    }
}

pub fn nationality_situation<'a>(
    nationality: &str,
    coworkers: impl Iterator<Item = &'a RulesEmployee> + Clone,
) -> NationalitySituation {
    let same = coworkers.clone().filter(|e| e.nationality.as_deref() == Some(nationality)).count();
    let mut others: Vec<&str> = Vec::new();
    for n in coworkers.filter_map(|e| e.nationality.as_deref()) {
        if n != nationality && !others.contains(&n) {
            others.push(n);
        }
    }
    NationalitySituation {
        same_nationality_coworkers: same > 0,
        other_nationalities: others.len() as f64,
    }
}

/// `productionStanding`: whether a coworker is stronger, whether one is
/// weaker, and how many are.
#[derive(Clone, Copy)]
pub struct ProductionStanding {
    pub stronger: bool,
    pub weaker: bool,
    pub weaker_count: f64,
}

pub fn production_standing(own: f64, peers: &[f64]) -> ProductionStanding {
    let weaker = peers.iter().filter(|&&p| p < own).count();
    ProductionStanding {
        stronger: peers.iter().any(|&p| p > own),
        weaker: weaker > 0,
        weaker_count: weaker as f64,
    }
}

/// A row of `peerProduction`: an employee's raw ordinary Production, and
/// whether they hold Rival and Mentor. Decoded from `{ production, rival,
/// mentor }`: the Production must be known (an input error otherwise), the
/// flags are read by truthiness.
#[derive(Clone, Copy, Deserialize)]
#[serde(try_from = "PeerRowInput")]
pub struct PeerRow {
    pub production: f64,
    pub rival: bool,
    pub mentor: bool,
}

#[derive(Deserialize)]
struct PeerRowInput {
    production: Option<f64>,
    #[serde(default)]
    rival: Truthy,
    #[serde(default)]
    mentor: Truthy,
}

impl TryFrom<PeerRowInput> for PeerRow {
    type Error = &'static str;
    fn try_from(input: PeerRowInput) -> Result<PeerRow, &'static str> {
        let production =
            input.production.filter(|p| p.is_finite()).ok_or("A row needs a known production.")?;
        Ok(PeerRow { production, rival: input.rival.0, mentor: input.mentor.0 })
    }
}

impl PeerRow {
    /// An employee's row on `day`, in their situation.
    fn of(e: &RulesEmployee, situation: &Situation, day: f64) -> PeerRow {
        PeerRow {
            production: ordinary_production(e, situation, day),
            rival: e.holds(Trait::Rival),
            mentor: e.holds(Trait::Mentor),
        }
    }
    /// A known coworker's row: from their model, or their Production alone.
    fn of_peer(p: &Peer, day: f64) -> PeerRow {
        match &p.model {
            Some(m) => PeerRow::of(m, &situation_of(p), day),
            None => PeerRow { production: p.production, rival: false, mentor: false },
        }
    }
}

/// `peerProduction`: the comparisons are frozen, then every self and
/// teammate effect applies.
pub fn peer_production(rows: &[PeerRow]) -> Vec<f64> {
    let (mut basis, mut out) = (Vec::new(), Vec::new());
    peer_production_into(rows, &mut basis, &mut out);
    out
}
/// `peer_production` into `out`, with `basis` as scratch (no allocation once
/// they have grown).
pub fn peer_production_into(rows: &[PeerRow], basis: &mut Vec<f64>, out: &mut Vec<f64>) {
    basis.clear();
    basis.extend(rows.iter().map(|r| r.production.max(1.0)));
    out.clear();
    for (i, row) in rows.iter().enumerate() {
        let (mut stronger, mut weaker, mut mentors) = (false, false, 0.0);
        for j in 0..rows.len() {
            if j == i {
                continue;
            }
            if basis[j] > basis[i] {
                stronger = true;
                if rows[j].mentor {
                    mentors += 1.0;
                }
            } else if basis[j] < basis[i] {
                weaker = true;
            }
        }
        let rival =
            if row.rival && rows.len() > 1 { if stronger { 3.0 } else { -1.0 } } else { 0.0 };
        let mentor = if row.mentor && weaker { -1.0 } else { 0.0 };
        out.push((row.production + rival + mentor + 2.0 * mentors).max(1.0));
    }
}

thread_local! {
    static SHARED_DEFAULT_SITUATION: Rc<Situation> = Rc::new(Situation::default());
    static SHARED_DEFAULT_CONTEXT: Rc<Context> = Rc::new(Context::default());
}
/// `DEFAULT_SITUATION`, shared.
pub fn default_situation() -> Rc<Situation> {
    SHARED_DEFAULT_SITUATION.with(Rc::clone)
}
/// `DEFAULT_CONTEXT`, shared.
fn default_context() -> Rc<Context> {
    SHARED_DEFAULT_CONTEXT.with(Rc::clone)
}
fn situation_of(p: &Peer) -> Rc<Situation> {
    p.situation.clone().unwrap_or_else(default_situation)
}
fn is_active(p: &Peer, day: f64) -> bool {
    p.model.as_ref().is_none_or(|m| day < working_days(m))
}

/// The ordinary pass: only Production counts.
struct OrdinaryPass<'a> {
    situation: &'a Situation,
    production: f64,
    arg: Option<Rc<str>>,
    age: f64,
    tenure_days: f64,
    employed_days: f64,
}
impl HourlyEffects for OrdinaryPass<'_> {
    fn situation(&self) -> &Situation {
        self.situation
    }
    fn held(&self) -> bool {
        true
    }
    fn male_coworkers(&self) -> f64 {
        self.situation.coworkers - self.situation.female_coworkers
    }
    fn happiness_loss(&self) -> f64 {
        0.0
    }
    fn arg(&self) -> Option<&str> {
        self.arg.as_deref()
    }
    fn age(&self) -> f64 {
        self.age
    }
    fn tenure_days(&self) -> f64 {
        self.tenure_days
    }
    fn employed_days(&self) -> f64 {
        self.employed_days
    }
    fn production(&mut self, delta: f64) -> f64 {
        self.production += delta;
        0.0
    }
    fn output_percent(&mut self, _: f64) -> f64 {
        0.0
    }
    fn happiness(&mut self, _: f64) -> f64 {
        0.0
    }
    fn responsibility(&mut self, _: f64) -> f64 {
        0.0
    }
    fn luck(&mut self, _: f64) -> f64 {
        0.0
    }
    fn team_luck(&mut self, _: f64) -> f64 {
        0.0
    }
    fn toolboxes(&mut self, _: f64) -> f64 {
        0.0
    }
    fn wage(&mut self, _: f64) -> f64 {
        0.0
    }
    fn raise(&mut self, _: f64) -> f64 {
        0.0
    }
    fn team_happiness(&mut self, _: f64) -> f64 {
        0.0
    }
    fn team_production(&mut self, _: f64) -> f64 {
        0.0
    }
    fn engine(&mut self) -> f64 {
        0.0
    }
    fn quick_study(&mut self) -> f64 {
        0.0
    }
    fn stat(&mut self, stat: StatArgument, delta: f64) -> f64 {
        if stat == StatArgument::Production { self.production(delta) } else { 0.0 }
    }
}

/// Production after the employee's ordinary traits
/// (not Rival or Mentor), unfloored, on day `day`.
pub fn ordinary_production(e: &RulesEmployee, situation: &Situation, day: f64) -> f64 {
    let patched;
    let s = match &situation.peers {
        Some(peers) => {
            let active: Vec<&Peer> = peers.iter().filter(|p| is_active(p, day)).collect();
            let mut with_peers = situation.clone();
            with_peers.coworkers = active.len() as f64;
            if let Some(nationality) = e.nationality.as_ref().or(situation.nationality.as_ref())
                && active.iter().all(|p| p.model.as_ref().is_some_and(|m| m.nationality.is_some()))
            {
                // Every active peer has a model here, so none is skipped.
                let models = active.iter().filter_map(|p| p.model.as_deref());
                nationality_situation(nationality, models).apply(&mut with_peers);
            }
            patched = with_peers;
            &patched
        }
        None => situation,
    };
    let mut x = OrdinaryPass {
        situation: s,
        production: e.production,
        arg: None,
        age: e.age + day,
        tenure_days: s.tenure_days + day + 1e-9,
        employed_days: s.employed_days + day,
    };
    for h in e.traits() {
        let Some(t) = h.code.known() else { continue };
        if unpaid_production(t) {
            continue;
        }
        x.arg = h.arg.clone();
        hourly(t, &mut x);
    }
    x.production
}

/// `comparisonProduction`: what Rival and Mentor compare.
pub fn comparison_production(e: &RulesEmployee, situation: &Situation, day: f64) -> f64 {
    ordinary_production(e, situation, day).max(1.0)
}

// --- Trait values ---

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Note {
    None,
    Unpriced,
    Partial,
}

/// The value of a trait with one of its possible arguments.
pub struct ArgumentOutcome {
    pub arg: Option<Rc<str>>,
    pub probability: f64,
    pub value: f64,
    pub wage_base: f64,
}

/// `traitValue`'s `{ value, outcomes, wageBase, note }`.
pub struct TraitResult {
    pub value: Option<f64>,
    pub outcomes: Vec<ArgumentOutcome>,
    pub wage_base: f64,
    pub note: Note,
}

impl TraitResult {
    fn flat(value: Option<f64>, note: Note) -> TraitResult {
        TraitResult { value, outcomes: Vec::new(), wage_base: 0.0, note }
    }
}

/// A day's patch of the situation from the known coworkers.
#[derive(Clone, Copy)]
struct SituationPatch {
    coworkers: f64,
    nationality: Option<NationalitySituation>,
    standing: ProductionStanding,
}
impl SituationPatch {
    fn apply(&self, s: &mut Situation) {
        s.coworkers = self.coworkers;
        if let Some(nationality) = self.nationality {
            nationality.apply(s);
        }
        s.stronger_coworker = self.standing.stronger;
        s.weaker_coworker = self.standing.weaker;
        s.weaker_count = self.standing.weaker_count;
    }
}
/// A stretch of days with the same ordinary Production and standing.
#[derive(Clone, Copy)]
struct Stretch {
    production_base: f64,
    /// What the known coworkers (`situation.peers`) make of it; None
    /// without them.
    peers: Option<PeerStretch>,
}
/// A stretch as the known coworkers make it.
#[derive(Clone, Copy)]
struct PeerStretch {
    /// The situation they give the day.
    patch: SituationPatch,
    /// The coworkers a team happiness effect reaches.
    happiness_recipients: f64,
    /// Rival's or Mentor's change to the roster's Production, settled with
    /// the day's standing.
    peer_production: Option<f64>,
}

/// The trait-value pass.
struct TraitValuePass<'a> {
    employee: &'a RulesEmployee,
    context: &'a Context,
    situation: Situation,
    held: bool,
    /// The career bonus.
    bonus: f64,
    sell_ratio: f64,
    points_per_hour: f64,
    coworker_base: f64,
    production_base: f64,
    happiness_recipients: f64,
    paid: bool,
    paid_today: f64,
    male_coworkers: f64,
    /// What a toolbox chance the trait adds counts for (`toolbox_factor`,
    /// with the employee's other traits).
    toolbox_factor: f64,
    /// The Luck the trait's toolbox finds are counted at.
    luck: f64,
    /// The day of the working life, which coworkers are still working.
    day: f64,
    arg: Option<Rc<str>>,
    age: f64,
    tenure_days: f64,
    employed_days: f64,
}
impl TraitValuePass<'_> {
    fn gain(&self, n: f64, happiness: Option<f64>) -> f64 {
        if self.held { n } else { happiness_gain(n, happiness) }
    }
}
impl HourlyEffects for TraitValuePass<'_> {
    fn situation(&self) -> &Situation {
        &self.situation
    }
    fn held(&self) -> bool {
        self.held
    }
    fn male_coworkers(&self) -> f64 {
        self.male_coworkers
    }
    fn happiness_loss(&self) -> f64 {
        self.employee.happiness_loss
    }
    fn arg(&self) -> Option<&str> {
        self.arg.as_deref()
    }
    fn age(&self) -> f64 {
        self.age
    }
    fn tenure_days(&self) -> f64 {
        self.tenure_days
    }
    fn employed_days(&self) -> f64 {
        self.employed_days
    }
    // Production never drops below 1, so a loss only counts down to it.
    fn production(&mut self, delta: f64) -> f64 {
        let points = ((self.production_base + delta).max(1.0) - self.production_base.max(1.0))
            / CFG.output_divisor;
        if !self.paid {
            return points * (1.0 + self.bonus) * self.sell_ratio;
        }
        self.paid_today += points;
        points * ((1.0 + self.bonus) * self.sell_ratio - self.employee.wage_expectation)
    }
    fn engine(&mut self) -> f64 {
        self.situation.engine_daily_prod / 24.0
            * (1.0 + self.situation.engine_bonus)
            * self.sell_ratio
    }
    fn output_percent(&mut self, percent: f64) -> f64 {
        self.points_per_hour * percent / 100.0 * self.sell_ratio
    }
    fn happiness(&mut self, delta: f64) -> f64 {
        self.points_per_hour * self.sell_ratio * self.gain(delta, self.employee.happiness) / 100.0
    }
    fn responsibility(&mut self, delta: f64) -> f64 {
        self.points_per_hour
            * self.sell_ratio
            * self.gain(CFG.responsibility_happiness * delta, self.employee.happiness)
            / 100.0
    }
    fn luck(&mut self, delta: f64) -> f64 {
        (toolbox_rate(shown_luck(self.luck + delta)) - toolbox_rate(shown_luck(self.luck)))
            * self.toolbox_factor
            * self.context.toolbox_value
    }
    fn toolboxes(&mut self, chances: f64) -> f64 {
        chances
            * toolbox_rate(shown_luck(self.luck))
            * self.toolbox_factor
            * self.context.toolbox_value
    }
    fn team_luck(&mut self, delta: f64) -> f64 {
        let s = &self.situation;
        let finds = match &s.peers {
            Some(peers) => peers
                .iter()
                .filter(|p| is_active(p, self.day))
                .map(|p| match &p.model {
                    Some(m) => coworker_luck_finds(m, s, delta, self.held),
                    None => unknown_coworker_luck_finds(s, delta),
                })
                .fold(0.0, |a, f| a + f),
            None => s.coworkers * unknown_coworker_luck_finds(s, delta),
        };
        finds * self.context.toolbox_value
    }
    fn wage(&mut self, factor: f64) -> f64 {
        -paid_points_per_hour(self.employee) * self.employee.wage_expectation * factor
    }
    fn raise(&mut self, raises: f64) -> f64 {
        -paid_points_per_hour(self.employee) * 0.02 * raises * wage_trait_multiplier(self.employee)
    }
    fn team_happiness(&mut self, delta: f64) -> f64 {
        self.happiness_recipients
            * self.coworker_base
            * self.gain(delta, self.situation.coworker_happiness)
            / 100.0
    }
    fn team_production(&mut self, delta: f64) -> f64 {
        let n = if self.situation.peers.is_some() {
            self.situation.weaker_count
        } else if self.situation.weaker_coworker {
            1.0
        } else {
            0.0
        };
        n * delta / CFG.output_divisor * (1.0 + self.bonus) * self.sell_ratio
    }
    fn quick_study(&mut self) -> f64 {
        self.points_per_hour * (career_bonus(self.employee, 2.0) - self.bonus) * self.sell_ratio
    }
    fn stat(&mut self, stat: StatArgument, delta: f64) -> f64 {
        match stat {
            StatArgument::Production => self.production(delta),
            StatArgument::Responsibility => self.responsibility(delta),
            StatArgument::Other => self.luck(delta),
        }
    }
}

/// The toolboxes an hour coworker `m` finds more when their Luck moves by
/// `delta`: at the Luck the game reports for them, never below 1, with their
/// own toolbox factor. A held trait's change is already in that report, so
/// it counts from the Luck without it.
fn coworker_luck_finds(m: &RulesEmployee, s: &Situation, delta: f64, held: bool) -> f64 {
    let sum = training_luck_sum(m);
    let (before, after) =
        if held && m.training_luck.is_some() { (sum - delta, sum) } else { (sum, sum + delta) };
    (toolbox_rate(shown_luck(after)) - toolbox_rate(shown_luck(before))) * toolbox_factor(m, s)
}
/// The same for a coworker whose Luck isn't known: the whole change, at
/// factor 1 (nothing with the storage full).
fn unknown_coworker_luck_finds(s: &Situation, delta: f64) -> f64 {
    if s.storage_full { 0.0 } else { delta * CFG.toolbox_chance_per_luck }
}

const STAT_ARGUMENTS: [&str; 3] = ["production", "responsibility", "luck"];

/// One argument a trait can take, and its chance.
struct ArgumentChance {
    arg: Option<Rc<str>>,
    probability: f64,
}

/// A trait's arguments: known ones stay; Diamond rolls each stat; a gained
/// Specialist takes the company's good, or a match if it is unknown.
fn trait_arguments(
    rule: &Rule,
    arg: Option<Rc<str>>,
    s: &Situation,
    held: bool,
) -> Vec<ArgumentChance> {
    if rule.arg == ArgumentKind::None || arg.is_some() {
        return vec![ArgumentChance { arg, probability: 1.0 }];
    }
    if rule.arg == ArgumentKind::Stat {
        return STAT_ARGUMENTS
            .iter()
            .map(|a| ArgumentChance { arg: Some(Rc::from(*a)), probability: 1.0 / 3.0 })
            .collect();
    }
    let good = if held { None } else { Some(s.product.clone().unwrap_or_else(|| "match".into())) };
    vec![ArgumentChance { arg: good, probability: 1.0 }]
}

/// For each working day, the first day of its stretch.
fn peer_steps(e: &RulesEmployee, situation: &Situation, days: usize) -> Vec<usize> {
    let mut decades = vec![e.age, situation.tenure_days + 1e-9];
    let mut retire = Vec::new();
    for p in situation.peers.iter().flat_map(|p| p.iter()) {
        let Some(m) = &p.model else { continue };
        retire.push(working_days(m));
        decades.push(m.age);
        decades.push(p.situation.as_ref().map_or(0.0, |x| x.tenure_days) + 1e-9);
        for q in p.situation.iter().flat_map(|x| x.peers.iter().flat_map(|q| q.iter())) {
            if let Some(model) = &q.model {
                retire.push(working_days(model));
            }
        }
    }
    let mut steps = vec![0; days];
    let mut start = 0;
    for (d, step) in steps.iter_mut().enumerate() {
        let df = d as f64;
        if d > 0
            && (decades
                .iter()
                .any(|&x| ((x + df) / 10.0).floor() != ((x + df - 1.0) / 10.0).floor())
                || retire.iter().any(|&a| (df < a) != (df - 1.0 < a)))
        {
            start = d;
        }
        *step = start;
    }
    steps
}

/// The stretch of day `day_index`, worked out on the stretch's first day.
fn day_state(
    t: Trait,
    e: &RulesEmployee,
    others: &RulesEmployee,
    situation: &mut Situation,
    day_index: usize,
    steps: &[usize],
    stretches: &mut [Option<Stretch>],
) -> Stretch {
    if let Some(stretch) = stretches[steps[day_index]] {
        return stretch;
    }
    let day = day_index as f64;
    let mut stretch =
        Stretch { production_base: ordinary_production(others, situation, day), peers: None };
    if let Some(peers) = situation.peers.clone() {
        let own = comparison_production(e, situation, day);
        let active: Vec<&Peer> = peers.iter().filter(|p| is_active(p, day)).collect();
        let productions: Vec<f64> = active
            .iter()
            .map(|p| match &p.model {
                Some(m) => comparison_production(m, &situation_of(p), day),
                None => p.production,
            })
            .collect();
        let happiness_recipients = if t == Trait::Comic
            && active.iter().all(|p| p.model.as_ref().is_some_and(|m| m.traits.is_some()))
        {
            (0..active.len())
                .filter(|&r| {
                    !(0..active.len()).any(|o| {
                        o != r && active[o].model.as_ref().is_some_and(|m| m.holds(Trait::Comic))
                    })
                })
                .count() as f64
        } else {
            active.len() as f64
        };
        let mut patch = SituationPatch {
            coworkers: productions.len() as f64,
            nationality: None,
            standing: production_standing(own, &productions),
        };
        if let Some(nationality) = e.nationality.clone().or_else(|| situation.nationality.clone())
            && active.iter().all(|p| p.model.as_ref().is_some_and(|m| m.nationality.is_some()))
        {
            // Every active peer has a model here, so none is skipped.
            let models = active.iter().filter_map(|p| p.model.as_deref());
            patch.nationality = Some(nationality_situation(&nationality, models));
        }
        let mut settled = None;
        if t == Trait::Rival || t == Trait::Mentor {
            // Settled with the day's standing in place, as the hourly pass sees it.
            let saved = situation.clone();
            patch.apply(situation);
            let subject = PeerRow::of(e, situation, day);
            let coworkers: Vec<PeerRow> = active.iter().map(|p| PeerRow::of_peer(p, day)).collect();
            let rows = |on: bool| {
                let own_row = if t == Trait::Rival {
                    PeerRow { rival: on, ..subject }
                } else {
                    PeerRow { mentor: on, ..subject }
                };
                let mut rows = vec![own_row];
                rows.extend_from_slice(&coworkers);
                rows
            };
            let without = peer_production(&rows(false));
            let with = peer_production(&rows(true));
            settled = Some(with.iter().zip(&without).fold(0.0, |v, (p, q)| v + p - q));
            *situation = saved;
        }
        stretch.peers = Some(PeerStretch { patch, happiness_recipients, peer_production: settled });
    }
    stretches[steps[day_index]] = Some(stretch);
    stretch
}

/// `traitValue`: the PP a trait adds over the working life; `held` prices
/// having it now (Rehab is minus that).
pub fn trait_value(
    code: &Code,
    e: &RulesEmployee,
    ctx: &Context,
    arg: Option<Rc<str>>,
    held: bool,
) -> TraitResult {
    let Some(t) = code.known() else {
        return TraitResult::flat(None, Note::None);
    };
    let rule = t.rule();
    // Recruiter is worth what the context says the company's hiring makes
    // it; 0 where no seat opens while the employee works.
    if let (Trait::Recruiter, Some(value)) = (t, ctx.recruiter_value) {
        return TraitResult::flat(Some(value), Note::None);
    }
    if rule.priced == Priced::Unpriced {
        return TraitResult::flat(None, Note::Unpriced);
    }
    if t == Trait::Anchor {
        let loss = if e.happiness.unwrap_or(50.0) < 30.0 {
            -0.5 * points_per_hour(e) * ctx.sell_ratio * hours_left(e)
        } else {
            0.0
        };
        return TraitResult::flat(Some(loss), Note::Partial);
    }
    let mut situation = (*ctx.situation).clone();
    if rule.partner && !situation.coworker_ids.iter().any(|id| Some(&**id) == arg.as_deref()) {
        return TraitResult::flat(Some(0.0), Note::None);
    }
    if let Some(peers) = &situation.peers {
        let own = wage_pp(e);
        situation.better_paid =
            peers.iter().filter(|p| p.wage_pp.is_some_and(|w| w > own + 1e-9)).count() as f64;
    }
    let bonus = career_bonus(e, 1.0);
    let sell_ratio = ctx.sell_ratio;
    // A coworker's output before bonuses, the base their happiness scales.
    let coworker_base = match ctx.coworker_output {
        Some(o) => o / (1.0 + bonus),
        None => points_per_hour(e) * sell_ratio,
    };
    // Day by day over the whole days of the working life: a part day at
    // the end isn't counted.
    let n = working_days(e).floor() as usize;
    let steps = peer_steps(e, &situation, n);
    let others = match &e.traits {
        Some(ts) => e.with_traits(ts.iter().filter(|h| !h.code.is(t)).cloned().collect()),
        None => e.clone(),
    };
    let mut stretches: Vec<Option<Stretch>> = vec![None; n];
    let arguments = trait_arguments(rule, arg, &situation, held);
    let male_coworkers = (situation.coworkers - situation.female_coworkers).max(0.0);
    let happiness_recipients = situation.coworkers;
    let toolbox_factor = match t {
        // Its rule is the full storage itself: Scavenger's doubling is left.
        Trait::Salvager if others.holds(Trait::Scavenger) => 2.0,
        Trait::Salvager => 1.0,
        _ => toolbox_factor(&others, &situation),
    };
    // Toolboxes are found at the Luck the game reports. A held trait's own
    // Luck is in that total, so its value starts from the total without it.
    let tenure_days = situation.tenure_days;
    let luck = |arg: Option<&str>| {
        if held && e.training_luck.is_some() {
            training_luck_sum(e) - own_luck(t, arg, tenure_days)
        } else {
            training_luck_sum(e)
        }
    };
    let mut x = TraitValuePass {
        employee: e,
        context: ctx,
        situation,
        held,
        bonus,
        sell_ratio,
        points_per_hour: points_per_hour(e),
        coworker_base,
        production_base: e.production,
        happiness_recipients,
        paid: crate::cfg::trait_production_paid() && !unpaid_production(t),
        paid_today: 0.0,
        male_coworkers,
        toolbox_factor,
        luck: luck(None),
        day: 0.0,
        arg: None,
        age: 0.0,
        tenure_days: 0.0,
        employed_days: 0.0,
    };
    let mut outcomes = Vec::with_capacity(arguments.len());
    for ArgumentChance { arg, probability } in arguments {
        let (mut total, mut wage_base) = (0.0, 0.0);
        x.arg = arg.clone();
        x.luck = luck(arg.as_deref());
        for day_index in 0..n {
            let stretch =
                day_state(t, e, &others, &mut x.situation, day_index, &steps, &mut stretches);
            x.production_base = stretch.production_base;
            if let Some(peers) = stretch.peers {
                x.happiness_recipients = peers.happiness_recipients;
                peers.patch.apply(&mut x.situation);
                if let Some(peer_production) = peers.peer_production {
                    total +=
                        peer_production / CFG.output_divisor * (1.0 + bonus) * sell_ratio * 24.0;
                    continue;
                }
            }
            let day = day_index as f64;
            x.day = day;
            x.age = e.age + day;
            x.tenure_days = x.situation.tenure_days + day;
            x.employed_days = x.situation.employed_days + day;
            x.paid_today = 0.0;
            total += hourly(t, &mut x) * 24.0;
            wage_base += x.paid_today * 24.0;
        }
        outcomes.push(ArgumentOutcome { arg, probability, value: total, wage_base });
    }
    let value = outcomes.iter().fold(0.0, |a, o| a + o.probability * o.value);
    let wage_base = outcomes.iter().fold(0.0, |a, o| a + o.probability * o.wage_base);
    if outcomes.len() <= 1 {
        outcomes.clear();
    }
    TraitResult { value: Some(value), outcomes, wage_base, note: Note::None }
}

fn is_negative(code: Option<&Code>) -> bool {
    code.and_then(Code::known).is_some_and(|t| t.rule().polarity == Polarity::Negative)
}
/// `conflicts(a, b)`.
fn conflicts(a: &Code, b: Trait) -> bool {
    a.known().is_some_and(|a| CONFLICTS[a as usize].has(b))
}

pub const ALL_POLARITIES: [Polarity; 3] = [Polarity::Positive, Polarity::Mixed, Polarity::Negative];

/// `eligibleTraits`: traits a Habit (positive) or Wild Card (any) could give.
pub fn eligible_traits(held: &[Code], gender: Option<&str>, polarities: &[Polarity]) -> Vec<Trait> {
    TRAITS
        .iter()
        .copied()
        .filter(|&t| {
            let r = t.rule();
            !r.partner
                && polarities.contains(&r.polarity)
                && !held.iter().any(|h| h.is(t))
                && !held.iter().any(|h| conflicts(h, t))
                && r.gender.is_none_or(|g| Some(gender_name(g)) == gender)
        })
        .collect()
}
/// `cutCornersTraits`: the bad traits a Cut corners can name: ones that
/// roll, take no argument and aren't partner traits, not held and not in
/// conflict with one held, for the employee's gender.
pub fn cut_corners_traits(held: &[Code], gender: Option<&str>) -> Vec<Trait> {
    eligible_traits(held, gender, &[Polarity::Negative])
        .into_iter()
        .filter(|t| {
            let r = t.rule();
            r.weight > 0 && r.arg == ArgumentKind::None
        })
        .collect()
}
pub fn gender_name(g: crate::traits::Gender) -> &'static str {
    match g {
        crate::traits::Gender::Male => "male",
        crate::traits::Gender::Female => "female",
    }
}
/// `wildCardRisk`: the share of a Wild Card's traits that are negative.
pub fn wild_card_risk(held: &[Code], gender: Option<&str>) -> Option<f64> {
    let pool = eligible_traits(held, gender, &ALL_POLARITIES);
    if pool.is_empty() {
        return None;
    }
    Some(
        pool.iter().filter(|t| t.rule().polarity == Polarity::Negative).count() as f64
            / pool.len() as f64,
    )
}
fn codes_of(held: &[Held]) -> Vec<Code> {
    held.iter().map(|h| h.code.clone()).collect()
}

// --- Card outcomes ---

/// A trait after a card: one the employee held (by index), or a new one.
#[derive(Clone)]
pub enum OutcomeTrait {
    Held(usize),
    New { trait_id: Trait, arg: Option<Rc<str>> },
}

/// A field a card set (by its name on the facade's employee), and its new
/// value.
pub struct FieldChange {
    pub name: &'static str,
    pub value: f64,
}

/// One resolved outcome of a card: the employee after it, their traits by
/// origin, and the fields it set, in the order the card sets them.
pub struct Outcome {
    pub probability: f64,
    pub arg: Option<Rc<str>>,
    pub next: RulesEmployee,
    pub traits: Option<Vec<OutcomeTrait>>,
    pub set: Vec<FieldChange>,
}

/// The traits a card leaves, before its stat (one roll of its gains).
#[derive(Clone)]
struct TraitRoll {
    probability: f64,
    traits: Vec<OutcomeTrait>,
    arg: Option<Rc<str>>,
}

fn resolve_traits(traits: &[OutcomeTrait], held: &[Held]) -> Vec<Held> {
    traits
        .iter()
        .map(|item| match item {
            OutcomeTrait::Held(i) => held[*i].clone(),
            OutcomeTrait::New { trait_id, arg } => {
                Held { code: Code::Known(*trait_id), arg: arg.clone() }
            }
        })
        .collect()
}
fn outcome_trait_is(item: &OutcomeTrait, held: &[Held], t: Trait) -> bool {
    match item {
        OutcomeTrait::Held(i) => held[*i].code.is(t),
        OutcomeTrait::New { trait_id, .. } => *trait_id == t,
    }
}

/// `cardOutcomes`: each roll applies all of a card's changes together. The
/// wage follows paid Production; wageExpectation (per paid point) stays,
/// but for Greedy, Modest and Negotiation.
pub fn card_outcomes(e: &RulesEmployee, c: &Card, ctx: &Context) -> Vec<Outcome> {
    match c.kind {
        Kind::Reroll => return Vec::new(),
        Kind::SecondWind => {
            let gain = c.gain;
            if !(gain.is_finite() && gain.fract() == 0.0) || gain <= 0.0 {
                return Vec::new();
            }
            if let Some(potential_max) = e.potential_max
                && potential_max + gain > CFG.potential_max_cap
            {
                return Vec::new();
            }
            let mut next = e.clone();
            let left = e.potential_left + gain;
            next.potential_left = left;
            let mut set = vec![FieldChange { name: "potentialLeft", value: left }];
            if let Some(potential_max) = e.potential_max {
                next.potential_max = Some(potential_max + gain);
                set.push(FieldChange { name: "potentialMax", value: potential_max + gain });
            }
            return vec![Outcome { probability: 1.0, arg: None, next, traits: None, set }];
        }
        _ => {}
    }
    let situation = &*ctx.situation;
    let held = e.traits();
    if c.kind == Kind::Rehab && !is_negative(c.code.as_ref()) {
        return Vec::new();
    }
    if !offered(e, c, ctx) {
        return Vec::new();
    }
    let gain: Vec<Option<Code>> = match c.kind {
        Kind::Habit | Kind::CutCorners => vec![c.code.clone()],
        Kind::HabitPair => c.codes.iter().flat_map(|cs| cs.iter().cloned().map(Some)).collect(),
        Kind::Mentoring => vec![c.to.clone()],
        _ => Vec::new(),
    };
    let remove: Vec<Code> = match c.kind {
        Kind::Rehab | Kind::RemoveTrait | Kind::Mentoring => c.code.iter().cloned().collect(),
        Kind::RehabAll => {
            held.iter().filter(|h| is_negative(Some(&h.code))).map(|h| h.code.clone()).collect()
        }
        _ => Vec::new(),
    };
    let kept = (0..held.len())
        .filter(|&i| !remove.contains(&held[i].code))
        .map(OutcomeTrait::Held)
        .collect();
    let mut rolls = vec![TraitRoll { probability: 1.0, traits: kept, arg: None }];
    let add = |before: Vec<TraitRoll>, code: Option<&Code>| -> Vec<TraitRoll> {
        before
            .into_iter()
            .flat_map(|roll| {
                let Some(t) = code.and_then(Code::known) else {
                    return vec![roll];
                };
                if roll.traits.iter().any(|item| outcome_trait_is(item, held, t)) {
                    return vec![roll];
                }
                trait_arguments(t.rule(), c.arg.clone(), situation, /* held */ false)
                    .into_iter()
                    .map(|ArgumentChance { arg, probability }| {
                        let mut traits = roll.traits.clone();
                        traits.push(OutcomeTrait::New { trait_id: t, arg: arg.clone() });
                        TraitRoll {
                            probability: roll.probability * probability,
                            arg: Some(arg.unwrap_or_else(|| t.code().into())),
                            traits,
                        }
                    })
                    .collect()
            })
            .collect()
    };
    for code in &gain {
        rolls = add(rolls, code.as_ref());
    }
    if c.kind == Kind::WildCard {
        let pool = eligible_traits(&codes_of(held), situation.gender.as_deref(), &ALL_POLARITIES);
        let n = pool.len() as f64;
        rolls = pool
            .iter()
            .flat_map(|&t| {
                add(rolls.clone(), Some(&Code::Known(t)))
                    .into_iter()
                    .map(|roll| TraitRoll { probability: roll.probability / n, ..roll })
                    .collect::<Vec<_>>()
            })
            .collect();
    }
    // The flat Production the employee's ordinary traits give today.
    let own_production = |traits: Vec<Held>| {
        ordinary_production(&e.with_traits(traits), situation, 0.0) - e.production
    };
    let held_production = own_production(held.to_vec());
    let moves = stat_moves(e, c);
    let mut outcomes = Vec::new();
    for roll in &rolls {
        let traits = resolve_traits(&roll.traits, held);
        let own = own_production(traits.clone());
        for (chance, changes) in &moves {
            let mut next = e.with_traits(traits.clone());
            let mut set = Vec::new();
            for &(stat, delta) in changes {
                if delta == 0.0 {
                    continue;
                }
                let value = e.stat(stat) + delta;
                next.set_stat(stat, value);
                set.push(FieldChange { name: stat.name(), value });
                // The facade's employee carries the reported Luck as well.
                if stat == Stat::Luck
                    && let Some(luck) = next.training_luck
                {
                    set.push(FieldChange { name: "trainingLuck", value: luck });
                }
            }
            let trait_production = e.trait_production + own - held_production;
            next.trait_production = trait_production;
            set.push(FieldChange { name: "traitProduction", value: trait_production });
            let paid_ratio = paid_production(&next) / paid_production(e);
            let mut factor = 1.0;
            for (t, multiplier) in [(Trait::Greedy, 1.2), (Trait::Modest, 0.85)] {
                let had = e.holds(t);
                let has = traits.iter().any(|h| h.code.is(t));
                if !had && has {
                    factor *= multiplier;
                }
                if had && !has {
                    factor /= multiplier;
                }
            }
            let raise_factor = factor * paid_ratio;
            let wage_expectation = e.wage_expectation;
            // Negotiation (and Long contract) lowers the expectation, never
            // below 0: one already at 0 has nothing left to lower.
            let lowers = matches!(c.kind, Kind::Negotiation | Kind::LongContract);
            if lowers && wage_expectation > 0.0 {
                factor *= (wage_expectation - c.drop * wage_trait_multiplier(e)).max(0.0)
                    / wage_expectation;
            }
            if let Some(wage) = e.wage {
                let wage = wage * factor * paid_ratio;
                next.wage = Some(wage);
                set.push(FieldChange { name: "wage", value: wage });
            }
            next.wage_expectation = wage_expectation * factor;
            set.push(FieldChange { name: "wageExpectation", value: wage_expectation * factor });
            if lowers && let Some(negotiation_expectation) = e.negotiation_expectation {
                let value = (1000.0 * (negotiation_expectation - c.drop)).round() / 1000.0;
                next.negotiation_expectation = Some(value);
                set.push(FieldChange { name: "negotiationExpectation", value });
            }
            let climbs = traits.iter().any(|h| h.code.is(Trait::Climber));
            let wage_trait = if traits.iter().any(|h| h.code.is(Trait::Greedy)) {
                1.2
            } else if traits.iter().any(|h| h.code.is(Trait::Modest)) {
                0.85
            } else {
                1.0
            };
            let climber_raise = match e.climber_raise {
                _ if !climbs => 0.0,
                Some(raise) => raise * raise_factor,
                None => {
                    paid_production(&next) / 4.0 * ctx.pp_value.unwrap_or(1.0) * 0.02 * wage_trait
                }
            };
            next.climber_raise = Some(climber_raise).filter(|&raise| raise != 0.0);
            set.push(FieldChange { name: "climberRaise", value: climber_raise });
            other_changes(e, c, &mut next, &mut set);
            outcomes.push(Outcome {
                probability: match chance {
                    Chance::Third => roll.probability / 3.0,
                    Chance::Share(p) => roll.probability * p,
                },
                arg: roll.arg.clone(),
                next,
                traits: Some(roll.traits.clone()),
                set,
            });
        }
    }
    outcomes
}

/// How likely one set of a card's stat changes is: a third (Wild Card's
/// random stat), or a share.
#[derive(Clone, Copy)]
enum Chance {
    Third,
    Share(f64),
}

/// A card's stat changes, each set with its chance: one set for most cards,
/// Wild Card's three random stats, Long shot's hit and miss.
fn stat_moves(e: &RulesEmployee, c: &Card) -> Vec<(Chance, Vec<(Stat, f64)>)> {
    let on = |delta: f64| c.stat.map(|stat| (stat, delta)).into_iter().collect::<Vec<_>>();
    match c.kind {
        Kind::WildCard => {
            Stat::ALL.iter().map(|&s| (Chance::Third, vec![(s, CFG.wild_card_stat_gain)])).collect()
        }
        Kind::Drill | Kind::Cram | Kind::CutCorners | Kind::StudyBuddy => {
            vec![(Chance::Share(1.0), on(c.delta))]
        }
        Kind::LongShot => {
            let hit = long_shot_chance(e);
            vec![(Chance::Share(hit), on(c.delta)), (Chance::Share(1.0 - hit), Vec::new())]
        }
        Kind::Retrain => {
            let mut moves = on(-c.delta);
            moves.extend(c.into.map(|to| (to, c.delta)));
            vec![(Chance::Share(1.0), moves)]
        }
        _ => vec![(Chance::Share(1.0), Vec::new())],
    }
}

/// The Luck the game shows for a sum of Luck, and finds toolboxes, rolls
/// Long shot and deals a hand's rarity at: never under `minStat`, however far
/// coworkers' Jinx, Burnout or a card's loss take the sum below it.
pub fn shown_luck(sum: f64) -> f64 {
    sum.max(CFG.min_stat)
}

/// The sum of Luck training and toolbox finds read: the one the game
/// reports (coworkers' Lucky Charm and Jinx, their own Gambler and Burnout),
/// left below 1 where it falls there, else their own.
fn training_luck_sum(e: &RulesEmployee) -> f64 {
    e.training_luck.unwrap_or(e.luck)
}

/// The Luck a hand's rarity, Long shot's chance and toolbox finds read,
/// after `delta` more of their own.
fn training_luck_after(e: &RulesEmployee, delta: f64) -> f64 {
    shown_luck(training_luck_sum(e) + delta)
}

/// The Luck a hand's rarity, Long shot's chance and toolbox finds read.
fn training_luck(e: &RulesEmployee) -> f64 {
    training_luck_after(e, 0.0)
}

/// `longShotChance`: Long shot's chance of its gain, by the employee's Luck
/// as training reads it, coworkers' effects included.
pub fn long_shot_chance(e: &RulesEmployee) -> f64 {
    long_shot_chance_at(training_luck(e))
}
fn long_shot_chance_at(luck: f64) -> f64 {
    let r = &CFG.cards;
    (r.long_shot_chance + r.long_shot_chance_per_luck * luck.max(0.0)).min(r.long_shot_chance_max)
}

/// The changes a card makes besides stats, traits and the wage: Cram's
/// potential, Health kick's age, Double down's boost, Long contract's lock.
/// Any card taken uses up a boost held: it was for this hand.
fn other_changes(
    e: &RulesEmployee,
    c: &Card,
    next: &mut RulesEmployee,
    set: &mut Vec<FieldChange>,
) {
    let r = &CFG.cards;
    if e.training_boost {
        next.training_boost = false;
        set.push(FieldChange { name: "trainingBoost", value: 0.0 });
    }
    match c.kind {
        Kind::StudyBuddy => {
            if let Some(id) = &c.coworker {
                let mut given = e.study_buddy_given.to_vec();
                match given.iter_mut().find(|(x, _)| x == id) {
                    Some((_, n)) => *n += c.delta,
                    None => given.push((id.clone(), c.delta)),
                }
                next.study_buddy_given = given.into();
            }
        }
        Kind::Cram => {
            let left = (e.potential_left - r.cram_potential_cost).max(0.0);
            next.potential_left = left;
            set.push(FieldChange { name: "potentialLeft", value: left });
            if let Some(potential_max) = e.potential_max {
                let value = potential_max - r.cram_potential_cost;
                next.potential_max = Some(value);
                set.push(FieldChange { name: "potentialMax", value });
            }
        }
        Kind::HealthKick => {
            let age = e.age - c.delta;
            next.age = age;
            set.push(FieldChange { name: "age", value: age });
            if let Some(days) = e.retire_in_days {
                next.retire_in_days = Some(days + c.delta);
                set.push(FieldChange { name: "retireInDays", value: days + c.delta });
            }
            next.health_kick_years = e.health_kick_years + c.delta;
            set.push(FieldChange { name: "healthKickYears", value: next.health_kick_years });
        }
        Kind::DoubleDown => {
            next.training_boost = true;
            set.push(FieldChange { name: "trainingBoost", value: 1.0 });
        }
        Kind::LongContract => {
            next.contract_days = r.long_contract_days;
            set.push(FieldChange { name: "contractDays", value: r.long_contract_days });
        }
        _ => {}
    }
}

/// `cardOffered`: whether the game can deal this card to the employee now,
/// for the cards of v0.28.6 (the others are checked where they are priced).
pub fn offered(e: &RulesEmployee, c: &Card, ctx: &Context) -> bool {
    let r = &CFG.cards;
    match c.kind {
        Kind::Cram => e.potential_left >= r.cram_potential_cost,
        Kind::DoubleDown => e.potential_left >= 1.0 && !e.training_boost,
        Kind::HealthKick => {
            e.age - c.delta >= r.health_kick_min_age
                && e.age < CFG.retire_age
                && e.health_kick_years + c.delta <= r.health_kick_max_years
        }
        Kind::Retrain => {
            c.stat.is_some_and(|s| e.stat(s) - c.delta >= r.retrain_floor) && c.into.is_some()
        }
        Kind::CutCorners => c.code.as_ref().and_then(Code::known).is_some_and(|t| {
            cut_corners_traits(&codes_of(e.traits()), ctx.situation.gender.as_deref()).contains(&t)
        }),
        // The coworker's points so far: what they had, and what this
        // employee has given them since.
        Kind::StudyBuddy => c.coworker.as_deref().is_some_and(|id| {
            let received = study_buddy(ctx, id).map_or_else(
                || ctx.situation.study_buddy_received_by(id),
                |w| w.employee.study_buddy_gain,
            );
            received + e.study_buddy_given_to(id) + c.delta <= r.study_buddy_max
        }),
        Kind::LongContract => can_negotiate(e, c.drop),
        _ => true,
    }
}

/// The coworker a Study buddy names, as the context models them; None when
/// they aren't modelled.
pub fn study_buddy<'a>(ctx: &'a Context, id: &str) -> Option<&'a crate::model::Coworker> {
    let situation = &ctx.situation;
    let at = situation.coworker_ids.iter().position(|x| &**x == id)?;
    let models = situation.coworker_models.as_deref()?;
    if models.len() != situation.coworker_ids.len() {
        return None;
    }
    models.get(at)
}

// --- Card values ---

/// A gained trait's value, kept in the memo.
struct GainedValue {
    trait_id: Trait,
    value: Option<f64>,
}

/// A training's value at one depth, kept in the memo.
struct ValueAtDepth {
    depth: f64,
    value: f64,
}

/// What a later hand gains from a Luck gain, kept in the memo.
struct LuckGain {
    delta: f64,
    value: f64,
}

/// Work shared by the cards of one pool (same employee and context).
/// Everything here is pure, so a handle keeps one for its life.
#[derive(Default)]
pub struct Memo {
    gained_traits: RefCell<Vec<GainedValue>>,
    /// Second Wind's value of a training, by depth.
    second_wind: RefCell<Vec<ValueAtDepth>>,
    /// The same with Double down's boost: a hand that isn't common.
    boosted: RefCell<Vec<ValueAtDepth>>,
    /// The hands a later training deals from, priced now.
    luck_pool: RefCell<Option<Rc<Pool>>>,
    /// What a later hand gains from a Luck gain, by the gain.
    luck_gains: RefCell<Vec<LuckGain>>,
}

fn gained_trait(code: &Code, e: &RulesEmployee, ctx: &Context, memo: Option<&Memo>) -> Option<f64> {
    let t = code.known();
    if let (Some(m), Some(t)) = (memo, t)
        && let Some(value) =
            m.gained_traits.borrow().iter().find(|x| x.trait_id == t).map(|x| x.value)
    {
        return value;
    }
    let value = trait_value(code, e, ctx, None, /* held */ false).value;
    if let (Some(m), Some(t)) = (memo, t) {
        m.gained_traits.borrow_mut().push(GainedValue { trait_id: t, value });
    }
    value
}

/// `cardValue`: a card's value over the working life; None if not offered.
pub fn card_value(
    e: &RulesEmployee,
    c: &Card,
    ctx: &Context,
    depth: f64,
    memo: &Memo,
) -> Option<f64> {
    match c.kind {
        Kind::Reroll => {
            return Some(model_only(training_outlook(e, ctx, &Price::Model, depth, memo)).value);
        }
        Kind::SecondWind => {
            return Some(model_only(second_wind_value(e, c.gain, ctx, depth, &Price::Model, memo)));
        }
        Kind::Cram
        | Kind::DoubleDown
        | Kind::LongShot
        | Kind::HealthKick
        | Kind::Retrain
        | Kind::CutCorners
        | Kind::StudyBuddy => return new_card_value(e, c, ctx, depth, memo),
        _ => {}
    }
    let mut value = match trait_card_value(e, c, ctx, Some(memo)) {
        None => hourly_gain(e, c, ctx).map(|h| h * hours_left(e)),
        Some(v) => v,
    }?;
    if c.kind == Kind::Drill && c.stat == Some(Stat::Luck) {
        value += future_luck_value(e, c.delta, ctx, memo);
    }
    Some(match after_card(e, c) {
        Some(next) => value + peer_shift(e, &next, ctx),
        None => value,
    })
}

const PEER_TRAITS: [Trait; 4] = [Trait::Rival, Trait::Mentor, Trait::PrimaDonna, Trait::Envious];
fn is_peer_trait(code: &Code) -> bool {
    code.known().is_some_and(|t| PEER_TRAITS.contains(&t))
}
/// An unpriced value (None) counts as 0 in a sum.
fn null_as_zero(value: Option<f64>) -> f64 {
    value.unwrap_or(0.0)
}

/// The employee after a card, if it changes Production, the
/// wage or the traits.
fn after_card(e: &RulesEmployee, c: &Card) -> Option<RulesEmployee> {
    if c.kind == Kind::WildCard {
        return None;
    }
    let outcome = card_outcomes(e, c, &default_context()).into_iter().next()?;
    let same_traits = match (&outcome.traits, &e.traits) {
        (None, _) => true,
        (Some(traits), Some(held)) => {
            traits.len() == held.len()
                && traits
                    .iter()
                    .enumerate()
                    .all(|(i, item)| matches!(item, OutcomeTrait::Held(j) if *j == i))
        }
        (Some(_), None) => false,
    };
    if outcome.next.production == e.production
        && outcome.next.wage_expectation == e.wage_expectation
        && same_traits
    {
        return None;
    }
    Some(outcome.next)
}

/// What going from `e` to `after` does to the standing traits,
/// the employee's own and each coworker's.
fn peer_shift(e: &RulesEmployee, after: &RulesEmployee, ctx: &Context) -> f64 {
    let mut total = 0.0;
    for t in after.traits().iter().filter(|t| is_peer_trait(&t.code)) {
        total +=
            null_as_zero(trait_value(&t.code, after, ctx, t.arg.clone(), /* held */ true).value)
                - null_as_zero(trait_value(&t.code, e, ctx, t.arg.clone(), /* held */ true).value);
    }
    let Some(models) = &ctx.situation.coworker_models else {
        return total;
    };
    let me = Peer {
        production: comparison_production(after, &ctx.situation, 0.0),
        wage_pp: Some(wage_pp(after)),
        model: Some(Rc::new(after.clone())),
        situation: Some(ctx.situation.clone()),
        is_self: true,
    };
    for coworker in models.iter() {
        let theirs: Vec<&Held> =
            coworker.employee.traits().iter().filter(|t| is_peer_trait(&t.code)).collect();
        if theirs.is_empty() {
            continue;
        }
        let mut moved_situation = (*coworker.context.situation).clone();
        moved_situation.peers = Some(
            coworker
                .context
                .situation
                .peers
                .iter()
                .flat_map(|p| p.iter())
                .map(|p| if p.is_self { me.clone() } else { p.clone() })
                .collect(),
        );
        let moved = Context { situation: Rc::new(moved_situation), ..(*coworker.context).clone() };
        for t in theirs {
            total += null_as_zero(
                trait_value(
                    &t.code,
                    &coworker.employee,
                    &moved,
                    t.arg.clone(),
                    /* held */ true,
                )
                .value,
            ) - null_as_zero(
                trait_value(
                    &t.code,
                    &coworker.employee,
                    &coworker.context,
                    t.arg.clone(),
                    /* held */ true,
                )
                .value,
            );
        }
    }
    total
}

/// `secondWindValue`: each extra training is priced like any training, made
/// that many days later, net of what its energy earns elsewhere. With a
/// `price` callback, the training is priced by it (and not kept in the
/// memo).
pub fn second_wind_value<E>(
    e: &RulesEmployee,
    gain: f64,
    ctx: &Context,
    depth: f64,
    price: &Price<E>,
    memo: &Memo,
) -> Result<f64, E> {
    price_with(price, |quote| second_wind_quoted(e, gain, ctx, depth, quote, memo))
}
fn second_wind_quoted(
    e: &RulesEmployee,
    gain: f64,
    ctx: &Context,
    depth: f64,
    price: &Quote,
    memo: &Memo,
) -> Result<f64, Stopped> {
    if depth <= 0.0 {
        return Ok(0.0);
    }
    let days = working_days(e);
    if days == 0.0 {
        return Ok(0.0);
    }
    let per_training = later_training(e, ctx, price, depth, memo, false)?;
    let mut total = 0.0;
    let mut j = 1.0;
    while j <= gain {
        let until = (e.potential_left + j) / e.trainings_per_day;
        total += (per_training * (days - until).max(0.0) / days - energy_on(&ctx.energy, until))
            .max(0.0);
        j += 1.0;
    }
    Ok(total)
}

/// A later training's expected best card, valued at `depth` (its cards at
/// one less), boosted by Double down or not. A boost held now is for the
/// next hand only, so later ones are dealt without it.
fn later_training(
    e: &RulesEmployee,
    ctx: &Context,
    price: &Quote,
    depth: f64,
    memo: &Memo,
    boosted: bool,
) -> Result<f64, Stopped> {
    let kept = if boosted { &memo.boosted } else { &memo.second_wind };
    if !price.is_given()
        && let Some(v) = kept.borrow().iter().find(|x| x.depth == depth).map(|x| x.value)
    {
        return Ok(v);
    }
    let plain;
    let e = if e.training_boost != boosted {
        plain = RulesEmployee { training_boost: boosted, ..e.clone() };
        &plain
    } else {
        e
    };
    let v = outlook_quoted(e, ctx, price, depth - 1.0, memo)?.value;
    if !price.is_given() {
        kept.borrow_mut().push(ValueAtDepth { depth, value: v });
    }
    Ok(v)
}

/// `cramCost`: the training Cram takes away, the last one left: a fresh
/// hand discounted to the working days left then, less what its energy
/// earns elsewhere. Valued at `depth`; at depth 0 its cards are valued
/// with no trainings after them.
pub fn cram_cost<E>(
    e: &RulesEmployee,
    ctx: &Context,
    depth: f64,
    price: &Price<E>,
    memo: &Memo,
) -> Result<f64, E> {
    price_with(price, |quote| cram_cost_quoted(e, ctx, depth, quote, memo))
}
fn cram_cost_quoted(
    e: &RulesEmployee,
    ctx: &Context,
    depth: f64,
    price: &Quote,
    memo: &Memo,
) -> Result<f64, Stopped> {
    let days = working_days(e);
    if depth < 0.0 || days == 0.0 || e.potential_left <= 0.0 {
        return Ok(0.0);
    }
    let per_training = later_training(e, ctx, price, depth, memo, false)?;
    let until = e.potential_left / e.trainings_per_day;
    Ok((per_training * (days - until).max(0.0) / days - energy_on(&ctx.energy, until)).max(0.0))
}

/// `doubleDownValue`: the next hand dealt without commons, against an
/// ordinary one, discounted to the working days left when it comes.
pub fn double_down_value<E>(
    e: &RulesEmployee,
    ctx: &Context,
    depth: f64,
    price: &Price<E>,
    memo: &Memo,
) -> Result<f64, E> {
    price_with(price, |quote| double_down_quoted(e, ctx, depth, quote, memo))
}
fn double_down_quoted(
    e: &RulesEmployee,
    ctx: &Context,
    depth: f64,
    price: &Quote,
    memo: &Memo,
) -> Result<f64, Stopped> {
    let days = working_days(e);
    if depth <= 0.0 || days == 0.0 || e.potential_left < 1.0 {
        return Ok(0.0);
    }
    let boosted = later_training(e, ctx, price, depth, memo, true)?;
    let ordinary = later_training(e, ctx, price, depth, memo, false)?;
    let until = 1.0 / e.trainings_per_day;
    Ok((boosted - ordinary) * (days - until).max(0.0) / days)
}

/// What a Study buddy's coworker gains: their own drill of it, priced in
/// their company; 0 when they aren't modelled.
pub fn study_buddy_share(c: &Card, ctx: &Context) -> f64 {
    let (Some(stat), Some(id)) = (c.stat, c.coworker.as_deref()) else { return 0.0 };
    let Some(w) = study_buddy(ctx, id) else { return 0.0 };
    let theirs = Context { future_training: false, ..(*w.context).clone() };
    null_as_zero(card_value(
        &w.employee,
        &Card::drill(stat, c.delta),
        &theirs,
        1.0,
        &Memo::default(),
    ))
}

/// The values of the cards of v0.28.6 that aren't a wage drop: each built
/// from a drill of the same stat, and the training, trait, years or hand
/// it adds or costs. None when the card isn't offered.
fn new_card_value(
    e: &RulesEmployee,
    c: &Card,
    ctx: &Context,
    depth: f64,
    memo: &Memo,
) -> Option<f64> {
    if !offered(e, c, ctx) {
        return None;
    }
    let drill = |stat: Option<Stat>, delta: f64| {
        stat.map_or(0.0, |s| null_as_zero(card_value(e, &Card::drill(s, delta), ctx, depth, memo)))
    };
    Some(match c.kind {
        Kind::Cram => {
            drill(c.stat, c.delta) - model_only(cram_cost(e, ctx, depth, &Price::Model, memo))
        }
        Kind::DoubleDown => model_only(double_down_value(e, ctx, depth, &Price::Model, memo)),
        Kind::LongShot => long_shot_chance(e) * drill(c.stat, c.delta),
        Kind::HealthKick => hourly_profit(e, ctx) * 24.0 * c.delta,
        Kind::Retrain => drill(c.into, c.delta) + drill(c.stat, -c.delta),
        // A trait this tool can't price counts as 0, as on a Wild Card.
        Kind::CutCorners => {
            null_as_zero(gained_trait(c.code.as_ref()?, e, ctx, Some(memo)))
                + drill(c.stat, c.delta)
        }
        Kind::StudyBuddy => drill(c.stat, c.delta) + study_buddy_share(c, ctx),
        _ => return None,
    })
}

/// `futureLuckValue`: extra Luck deals the remaining hands rarer, and
/// their Long shots hit more often.
pub fn future_luck_value(e: &RulesEmployee, delta: f64, ctx: &Context, memo: &Memo) -> f64 {
    if !ctx.future_training || delta == 0.0 {
        return 0.0;
    }
    let days = working_days(e);
    let count = e.potential_left.max(0.0);
    if days <= 0.0 || count == 0.0 {
        return 0.0;
    }
    let gain = later_hand_gain(e, delta, ctx, memo);
    let mut total = 0.0;
    let mut k = 1.0;
    while k <= count {
        total += gain * (days - k / e.trainings_per_day).max(0.0) / days;
        k += 1.0;
    }
    total
}

/// What a later hand gains from `delta` more Luck: it is dealt at the new
/// shown Luck's rarity odds, and its Long shots are priced at its chance,
/// which stops at its cap.
fn later_hand_gain(e: &RulesEmployee, delta: f64, ctx: &Context, memo: &Memo) -> f64 {
    let known = memo.luck_gains.borrow().iter().find(|g| g.delta == delta).map(|g| g.value);
    if let Some(value) = known {
        return value;
    }
    let known = memo.luck_pool.borrow().clone();
    let now = match known {
        Some(p) => p,
        None => {
            // Trait values don't depend on futureTraining, so the memo's carry over.
            let no_future = Context { future_training: false, ..ctx.clone() };
            let mut pool = model_only(card_pool(e, &no_future, &Price::Model, 0.0, memo));
            pool.0[1].retain(|c| c.card.kind != Kind::Reroll);
            let pool = Rc::new(pool);
            *memo.luck_pool.borrow_mut() = Some(pool.clone());
            pool
        }
    };
    let (luck, after) = (training_luck(e), training_luck_after(e, delta));
    let scale = long_shot_chance_at(after) / long_shot_chance_at(luck);
    let repriced;
    let later = if scale == 1.0 {
        &*now
    } else {
        let mut pool = (*now).clone();
        for c in pool.0.iter_mut().flatten().filter(|c| c.card.kind == Kind::LongShot) {
            c.value *= scale;
        }
        repriced = pool;
        &repriced
    };
    let management = ctx.management;
    let value =
        reroll_value(later, after, management, false) - reroll_value(&now, luck, management, false);
    memo.luck_gains.borrow_mut().push(LuckGain { delta, value });
    value
}

/// Whether "Two new habits" can be priced without this trait: a positive
/// trait that has no value here (Trainer, or Recruiter in a company whose
/// hiring isn't known) can only add to the other trait's value.
pub fn left_out_of_pair(code: &Code) -> bool {
    code.known().is_some_and(|t| {
        let rule = t.rule();
        rule.priced == Priced::Unpriced && rule.polarity == Polarity::Positive
    })
}

/// A trait card's value; None for a card that isn't one.
fn trait_card_value(
    e: &RulesEmployee,
    c: &Card,
    ctx: &Context,
    memo: Option<&Memo>,
) -> Option<Option<f64>> {
    let held = e.traits();
    let gained = |code: &Code| gained_trait(code, e, ctx, memo);
    let having = |code: &Code| {
        let arg = held.iter().find(|h| h.code == *code).and_then(|h| h.arg.clone());
        trait_value(code, e, ctx, arg, /* held */ true).value
    };
    Some(match c.kind {
        Kind::Habit => c.code.as_ref().and_then(gained),
        Kind::Rehab | Kind::RemoveTrait => {
            let Some(code) = &c.code else {
                return Some(None);
            };
            if c.kind == Kind::Rehab && !is_negative(Some(code)) {
                return Some(None);
            }
            having(code).map(|x| -x)
        }
        Kind::Mentoring => {
            // One held trait moved up its ladder: the next step, valued
            // without the trait it replaces, less the held trait.
            let (Some(code), Some(to)) = (&c.code, &c.to) else {
                return Some(None);
            };
            let from = having(code);
            let to = trait_value(
                to,
                &e.with_traits(held.iter().filter(|h| h.code != *code).cloned().collect()),
                ctx,
                None,
                false,
            )
            .value;
            match (from, to) {
                (Some(f), Some(t)) => Some(t - f),
                _ => None,
            }
        }
        Kind::HabitPair => {
            // With one trait priced and the other left out, the pair is
            // worth at least the priced one.
            let Some([a, b]) = c.codes.as_deref() else {
                return Some(None);
            };
            match (gained(a), gained(b)) {
                (Some(x), Some(y)) => Some(x + y),
                (Some(x), None) if left_out_of_pair(b) => Some(x),
                (None, Some(y)) if left_out_of_pair(a) => Some(y),
                _ => None,
            }
        }
        Kind::RehabAll => {
            Some(held.iter().filter(|h| is_negative(Some(&h.code))).fold(0.0, |a, h| {
                a - trait_value(&h.code, e, ctx, h.arg.clone(), /* held */ true)
                    .value
                    .unwrap_or(0.0)
            }))
        }
        Kind::WildCard => {
            // A random eligible trait, good or bad (unpriced ones count as 0),
            // and +2 to a random stat.
            let pool =
                eligible_traits(&codes_of(held), ctx.situation.gender.as_deref(), &ALL_POLARITIES);
            let traits = pool.iter().fold(0.0, |a, &t| a + gained(&Code::Known(t)).unwrap_or(0.0))
                / if pool.is_empty() { 1.0 } else { pool.len() as f64 };
            let fresh = Memo::default();
            let stats = Stat::ALL.iter().fold(0.0, |a, &stat| {
                a + null_as_zero(card_value(
                    e,
                    &Card::drill(stat, CFG.wild_card_stat_gain),
                    ctx,
                    1.0,
                    memo.unwrap_or(&fresh),
                ))
            }) / 3.0;
            Some(traits + stats)
        }
        _ => return None,
    })
}

/// A Wild Card outcome: a trait and a stat, priced apart.
pub struct WildCardOutcome {
    pub probability: f64,
    pub value: f64,
    pub trait_id: Trait,
    /// The trait can't be priced (its value counts as 0).
    pub unpriced: bool,
}

/// `wildCardOutcomes`.
pub fn wild_card_outcomes(e: &RulesEmployee, ctx: &Context, memo: &Memo) -> Vec<WildCardOutcome> {
    let pool =
        eligible_traits(&codes_of(e.traits()), ctx.situation.gender.as_deref(), &ALL_POLARITIES);
    let stats: Vec<f64> = Stat::ALL
        .iter()
        .map(|&stat| {
            null_as_zero(card_value(e, &Card::drill(stat, CFG.wild_card_stat_gain), ctx, 1.0, memo))
        })
        .collect();
    let n = pool.len() as f64;
    pool.iter()
        .flat_map(|&t| {
            let value = trait_value(&Code::Known(t), e, ctx, None, /* held */ false).value;
            stats
                .iter()
                .map(move |&stat_value| WildCardOutcome {
                    probability: 1.0 / (3.0 * n),
                    value: value.unwrap_or(0.0) + stat_value,
                    trait_id: t,
                    unpriced: value.is_none(),
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

// --- Pools and outlooks ---

/// A card's price: the model's own, or one given: `price(card)`, a number,
/// None to leave the card out, or why it failed (`E`). The JS callback
/// (`js_quote`) and the module's own prices (the career's pool, card
/// pricing's Reroll) are given ones.
pub enum Price<'a, E> {
    Model,
    Given(&'a dyn Fn(&Card) -> Result<Option<f64>, E>),
}

// `Function.prototype.call`. The Rust names here also name the glue's
// import shims, so renaming them changes js/wasm/employee_model.js.
#[wasm_bindgen]
extern "C" {
    /// A JS function.
    #[wasm_bindgen(js_name = Function)]
    pub type JsFn;
    #[wasm_bindgen(method, catch, js_name = call)]
    fn call1(this: &JsFn, this_arg: &JsValue, a: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = call)]
    fn call3(
        this: &JsFn,
        this_arg: &JsValue,
        a: &JsValue,
        b: &JsValue,
        c: &JsValue,
    ) -> Result<JsValue, JsValue>;
}

/// A JS value as JS arithmetic reads it (`null` -> 0, `undefined` -> NaN).
pub fn js_number(v: &JsValue) -> f64 {
    if let Some(x) = v.as_f64() {
        x
    } else if v.is_null() {
        0.0
    } else if let Some(b) = v.as_bool() {
        if b { 1.0 } else { 0.0 }
    } else {
        f64::NAN
    }
}
/// `f(a, b, c)` for a JS function, read as a number.
pub fn call_js_function(f: &JsValue, a: f64, b: f64, c: &str) -> Result<f64, JsValue> {
    let r = f.unchecked_ref::<JsFn>().call3(
        &JsValue::UNDEFINED,
        &a.into(),
        &b.into(),
        &JsValue::from_str(c),
    )?;
    Ok(js_number(&r))
}

/// The JS `price` callback's price of `c`: a number, or None for null (or
/// anything else); what it throws is the failure.
pub fn js_quote(price: &JsValue, c: &Card) -> Result<Option<f64>, JsValue> {
    let r = price.unchecked_ref::<JsFn>().call1(&JsValue::UNDEFINED, &crate::io::to_js(c)?)?;
    Ok(r.as_f64())
}

/// A price as the priced rules' bodies take it, whatever its failure: a
/// given price that fails stops the body (`Stopped`), and `price_with`
/// returns why. So each body is one function, not a copy per failure type
/// (~4 KB each).
enum Quote<'a> {
    Model,
    Given(&'a dyn Fn(&Card) -> Result<Option<f64>, Stopped>),
}
/// A given price failed: `price_with` holds why.
struct Stopped;

impl Quote<'_> {
    /// Whether a price is given.
    fn is_given(&self) -> bool {
        matches!(self, Quote::Given(_))
    }
    /// The given price of `c`; None from the model's own.
    fn quote(&self, c: &Card) -> Result<Option<f64>, Stopped> {
        match self {
            Quote::Model => Ok(None),
            Quote::Given(f) => f(c),
        }
    }
}

/// `body` priced by `price`: what it returns, or the given price's failure
/// that stopped it.
fn price_with<E, T>(
    price: &Price<E>,
    body: impl FnOnce(&Quote) -> Result<T, Stopped>,
) -> Result<T, E> {
    let failure = Cell::new(None);
    let given;
    let quote = match price {
        Price::Model => Quote::Model,
        Price::Given(f) => {
            given = |c: &Card| {
                f(c).map_err(|why| {
                    failure.set(Some(why));
                    Stopped
                })
            };
            Quote::Given(&given)
        }
    };
    body(&quote).map_err(|Stopped| failure.take().expect("a given price stops only when it fails"))
}
/// What a price that can't fail gives: the model's own, or a given one
/// that never fails.
pub fn model_only<T>(r: Result<T, Infallible>) -> T {
    let Ok(v) = r;
    v
}

#[derive(Clone, PartialEq)]
pub struct PoolCard {
    pub card: Card,
    pub value: f64,
}
impl Serialize for PoolCard {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(None)?;
        self.card.entries(&mut map)?;
        map.serialize_entry("value", &self.value)?;
        map.end()
    }
}
/// The card pool by rarity, in `Rarity::ALL` order.
#[derive(Clone, Default, PartialEq)]
pub struct Pool(pub [Vec<PoolCard>; 5]);
impl Serialize for Pool {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(Some(5))?;
        for (rarity, cards) in Rarity::ALL.iter().zip(&self.0) {
            map.serialize_entry(rarity.code(), cards)?;
        }
        map.end()
    }
}
impl Pool {
    fn values(&self, rarity_index: usize) -> Vec<f64> {
        self.0[rarity_index].iter().map(|c| c.value).collect()
    }
    /// A rarity's card values by what a hand deals as one (`hand_group`),
    /// in the order the groups first appear.
    pub fn groups(&self, rarity_index: usize) -> Vec<Vec<f64>> {
        group_values(self.0[rarity_index].iter().map(|c| (&c.card, c.value)))
    }
}

/// `handGroup`: what a hand deals as one card. The game lists a card for
/// each stat, trait and coworker it can name, but a hand isn't dealt
/// evenly over that list: in the picks since v0.28.6, Second Wind was
/// taken from 48 epic hands where such a draw puts it in about 8. Nor is
/// a kind and its stat one card (it puts Second Wind in at most 44 of
/// those hands). Taken here, as the only draw the picks allow: a hand
/// deals three different kinds evenly, and each card's stat, trait or
/// coworker is drawn evenly among those its kind can name. Not seen in
/// a dealt hand yet: whether two cards of one kind can share a hand.
pub fn hand_group(c: &Card) -> u32 {
    c.kind as u32
}

/// Values grouped by `hand_group`, in first-seen order.
pub fn group_values<'a>(cards: impl Iterator<Item = (&'a Card, f64)>) -> Vec<Vec<f64>> {
    let mut keys: Vec<u32> = Vec::new();
    let mut groups: Vec<Vec<f64>> = Vec::new();
    for (card, value) in cards {
        let key = hand_group(card);
        match keys.iter().position(|&k| k == key) {
            Some(i) => groups[i].push(value),
            None => {
                keys.push(key);
                groups.push(vec![value]);
            }
        }
    }
    groups
}

/// `expectedBest`: the expected best card of a hand of `k` different
/// groups, dealt evenly, each card drawn evenly within its group. With
/// every group a single card it is `expected_max`.
pub fn expected_best(groups: &[Vec<f64>], k: f64) -> f64 {
    let groups: Vec<&Vec<f64>> = groups.iter().filter(|g| !g.is_empty()).collect();
    if groups.is_empty() {
        return 0.0;
    }
    if groups.iter().all(|g| g.len() == 1) {
        let vals: Vec<f64> = groups.iter().map(|g| g[0]).collect();
        return expected_max(&vals, k);
    }
    let sorted: Vec<Vec<f64>> = groups
        .iter()
        .map(|g| {
            let mut g = g.to_vec();
            sort_numbers(&mut g);
            g
        })
        .collect();
    let mut levels: Vec<f64> = sorted.iter().flatten().copied().collect();
    sort_numbers(&mut levels);
    levels.dedup();
    let n = sorted.len();
    let take = (k.max(0.0) as usize).min(n);
    let hands = choose(n as f64, take as f64);
    // P(best <= x) = e_take(F_1(x), ..., F_n(x)) / C(n, take): the
    // elementary symmetric sum over the hands of each group's CDF.
    let mut below = vec![0usize; n];
    let mut previous = 0.0;
    let mut total = 0.0;
    let mut sums = vec![0.0; take + 1];
    for &x in &levels {
        sums.iter_mut().for_each(|s| *s = 0.0);
        sums[0] = 1.0;
        for (g, values) in sorted.iter().enumerate() {
            while below[g] < values.len() && values[below[g]] <= x {
                below[g] += 1;
            }
            let f = below[g] as f64 / values.len() as f64;
            for j in (1..=take).rev() {
                sums[j] += sums[j - 1] * f;
            }
        }
        let p = sums[take] / hands;
        total += x * (p - previous);
        previous = p;
    }
    total
}

/// `cardPool`: every card a training could deal this employee now, priced.
pub fn card_pool<E>(
    e: &RulesEmployee,
    ctx: &Context,
    price: &Price<E>,
    depth: f64,
    memo: &Memo,
) -> Result<Pool, E> {
    price_with(price, |quote| pool_quoted(e, ctx, quote, depth, memo))
}
fn pool_quoted(
    e: &RulesEmployee,
    ctx: &Context,
    price: &Quote,
    depth: f64,
    memo: &Memo,
) -> Result<Pool, Stopped> {
    let held = e.traits();
    let codes = codes_of(held);
    let value = |c: &Card| -> Result<f64, Stopped> {
        Ok(null_as_zero(if price.is_given() {
            price.quote(c)?
        } else {
            card_value(e, c, ctx, depth, memo)
        }))
    };
    // Each gained trait's value, priced once.
    let mut trait_values: Vec<(Trait, f64)> = Vec::new();
    let mut gained_value = |t: Trait| -> Result<f64, Stopped> {
        if let Some(&(_, v)) = trait_values.iter().find(|&&(known, _)| known == t) {
            return Ok(v);
        }
        let code = Code::Known(t);
        let v = null_as_zero(if price.is_given() {
            price.quote(&Card::with_code(Kind::Habit, code))?
        } else {
            gained_trait(&code, e, ctx, Some(memo))
        });
        trait_values.push((t, v));
        Ok(v)
    };
    let mut pool = Pool::default();
    for (rarity_index, &rarity) in Rarity::ALL.iter().enumerate() {
        for c in numeric_cards(rarity) {
            let card = Card::from(c);
            if card.kind == Kind::SecondWind
                && let Some(potential_max) = e.potential_max
                && potential_max + card.gain > CFG.potential_max_cap
            {
                continue;
            }
            if !offered(e, &card, ctx) {
                continue;
            }
            let v = if price.is_given() {
                price.quote(&card)?
            } else {
                card_value(e, &card, ctx, depth, memo)
            };
            if let Some(v) = v {
                pool.0[rarity_index].push(PoolCard { card, value: v });
            }
        }
    }
    // By rarity index: 1 Uncommon, 2 Rare, 3 Epic, 4 Legendary.
    let negatives: Vec<&Held> = held.iter().filter(|h| is_negative(Some(&h.code))).collect();
    for h in &negatives {
        let card = Card::with_code(Kind::Rehab, h.code.clone());
        let v = value(&card)?;
        pool.0[2].push(PoolCard { card, value: v });
    }
    if negatives.len() >= 2 {
        let card = Card::new(Kind::RehabAll);
        let v = value(&card)?;
        pool.0[4].push(PoolCard { card, value: v });
    }
    let positives = eligible_traits(&codes, ctx.situation.gender.as_deref(), &[Polarity::Positive]);
    for &t in &positives {
        let v = gained_value(t)?;
        pool.0[3].push(PoolCard { card: Card::with_code(Kind::Habit, Code::Known(t)), value: v });
    }
    for i in 0..positives.len() {
        for j in i + 1..positives.len() {
            let (a, b) = (positives[i], positives[j]);
            if CONFLICTS[a as usize].has(b) {
                continue;
            }
            let card = Card {
                codes: Some(Rc::from([Code::Known(a), Code::Known(b)])),
                ..Card::new(Kind::HabitPair)
            };
            let v = match price.quote(&card)? {
                Some(v) if price.is_given() => v,
                _ => gained_value(a)? + gained_value(b)?,
            };
            pool.0[4].push(PoolCard { card, value: v });
        }
    }
    if !eligible_traits(&codes, ctx.situation.gender.as_deref(), &ALL_POLARITIES).is_empty() {
        let card = Card::new(Kind::WildCard);
        let v = value(&card)?;
        pool.0[2].push(PoolCard { card, value: v });
    }
    for t in cut_corners_traits(&codes, ctx.situation.gender.as_deref()) {
        for stat in Stat::ALL {
            let card = Card {
                stat: Some(stat),
                delta: CFG.cards.cut_corners_gain,
                code: Some(Code::Known(t)),
                ..Card::new(Kind::CutCorners)
            };
            let v = value(&card)?;
            pool.0[1].push(PoolCard { card, value: v });
        }
    }
    for id in ctx.situation.coworker_ids.iter() {
        for stat in Stat::ALL {
            let card = Card {
                stat: Some(stat),
                delta: CFG.cards.study_buddy_gain,
                coworker: Some(id.clone()),
                ..Card::new(Kind::StudyBuddy)
            };
            if !offered(e, &card, ctx) {
                continue;
            }
            let v = value(&card)?;
            pool.0[1].push(PoolCard { card, value: v });
        }
    }
    let reroll = reroll_value(&pool, training_luck(e), ctx.management, e.training_boost);
    pool.0[1].push(PoolCard { card: Card::new(Kind::Reroll), value: reroll });
    Ok(pool)
}

/// `choose(n, k)`: the binomial coefficient.
fn choose(n: f64, k: f64) -> f64 {
    let mut v = 1.0;
    let mut i = 0.0;
    while i < k {
        v *= (n - i) / (i + 1.0);
        i += 1.0;
    }
    v
}

/// The rarity odds of a hand: Double down's boost takes out common, and
/// the other rarities keep their shares.
pub fn hand_odds(luck: f64, management: f64, boosted: bool) -> [f64; 5] {
    let mut odds = rarity_odds(luck, management);
    if boosted {
        let rest = 1.0 - odds[0];
        odds[0] = 0.0;
        if rest > 0.0 {
            odds = odds.map(|p| p / rest);
        }
    }
    odds
}

/// Reroll's value: on each interval between Uncommon card values,
/// E[new hand] = a + bR; hands holding Reroll take max(R, best of the rest).
/// A boosted hand's Reroll deals a boosted hand.
pub fn reroll_value(pool: &Pool, luck: f64, management: f64, boosted: bool) -> f64 {
    let odds = hand_odds(luck, management, boosted);
    let k = CFG.hand_size;
    let open: Vec<usize> =
        (0..5).filter(|&r| (pool.0[r].len() + usize::from(r == 1)) as f64 >= k).collect();
    let norm = open.iter().fold(0.0, |s, &r| s + odds[r]);
    if norm == 0.0 {
        return 0.0;
    }
    if open.iter().any(|&r| pool.groups(r).iter().any(|g| g.len() > 1)) {
        return grouped_reroll_value(pool, &odds, &open, norm);
    }
    let p = if open.contains(&1) { odds[1] / norm } else { 0.0 };
    let mut vals = pool.values(1);
    sort_numbers(&mut vals);
    let n = (vals.len() + 1) as f64;
    let mut a = open
        .iter()
        .filter(|&&r| r != 1)
        .fold(0.0, |s, &r| s + odds[r] / norm * expected_max(&pool.values(r), k))
        + p * (n - k) / n * expected_max(&vals, k);
    let skip = (k - 2.0) as usize;
    // (value, chance it is the best of the rest of a hand holding Reroll).
    let maxima: Vec<(f64, f64)> = vals
        .get(skip..)
        .unwrap_or(&[])
        .iter()
        .enumerate()
        .map(|(j, &value)| (value, p * choose(j as f64 + k - 2.0, k - 2.0) / choose(n, k)))
        .collect();
    a += maxima.iter().fold(0.0, |s, &(value, chance)| s + chance * value);
    let mut b = 0.0;
    for &(value, chance) in &maxima {
        let v = a / (1.0 - b);
        if v <= value {
            return v;
        }
        a -= chance * value;
        b += chance;
    }
    // Every hand holds Reroll (Uncommon alone, 3 cards): rerolling gains
    // nothing, and the hand is worth its best card.
    match maxima.last() {
        Some(&(best, _)) if b >= 1.0 - 1e-12 => best,
        _ => a / (1.0 - b),
    }
}

/// Reroll's value when a hand deals groups (`expected_best`): the value R
/// of a new hand, in which a hand holding Reroll is worth its best other
/// card or R, found by iterating (each step moves R by less than the
/// chance of drawing Reroll, so it converges).
fn grouped_reroll_value(pool: &Pool, odds: &[f64; 5], open: &[usize], norm: f64) -> f64 {
    let k = CFG.hand_size;
    let others = open
        .iter()
        .filter(|&&r| r != 1)
        .fold(0.0, |s, &r| s + odds[r] / norm * expected_best(&pool.groups(r), k));
    if !open.contains(&1) {
        return others;
    }
    let p = odds[1] / norm;
    let mut groups = pool.groups(1);
    groups.push(vec![0.0]);
    let last = groups.len() - 1;
    let mut value = 0.0;
    for _ in 0..200 {
        groups[last][0] = value;
        let next = others + p * expected_best(&groups, k);
        let moved = (next - value).abs();
        value = next;
        if moved <= 1e-12 * value.abs().max(1.0) {
            break;
        }
    }
    value
}

/// The expected best of k cards dealt from vals.
pub fn expected_max(vals: &[f64], k: f64) -> f64 {
    let mut v = vals.to_vec();
    sort_numbers(&mut v);
    let n = v.len() as f64;
    if v.is_empty() {
        return 0.0;
    }
    if n <= k {
        return v[v.len() - 1];
    }
    let mut w = 1.0;
    let mut i = 0.0;
    while i < k {
        w *= (k - i) / (n - i);
        i += 1.0;
    }
    let mut total = 0.0;
    let mut i = k - 1.0;
    while i < n {
        total += w * v[i as usize];
        w *= (i + 1.0) / (i + 2.0 - k);
        i += 1.0;
    }
    total
}

/// One rarity of `trainingOutlook`: its chance, its pool's size and the
/// expected best of a hand of it.
pub struct RarityOutlook {
    pub rarity: Rarity,
    pub probability: f64,
    pub cards: usize,
    pub value: f64,
}
pub struct Outlook {
    pub value: f64,
    pub rarities: Vec<RarityOutlook>,
}
impl Serialize for RarityOutlook {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut m = s.serialize_struct("RarityOutlook", 4)?;
        m.serialize_field("rarity", self.rarity.code())?;
        m.serialize_field("p", &self.probability)?;
        m.serialize_field("cards", &self.cards)?;
        m.serialize_field("value", &self.value)?;
        m.end()
    }
}
impl Serialize for Outlook {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut m = s.serialize_struct("Outlook", 2)?;
        m.serialize_field("value", &self.value)?;
        m.serialize_field("rarities", &self.rarities)?;
        m.end()
    }
}

/// `trainingOutlook`: the rarity roll (among rarities with a full hand),
/// then the best of the hand dealt.
pub fn training_outlook<E>(
    e: &RulesEmployee,
    ctx: &Context,
    price: &Price<E>,
    depth: f64,
    memo: &Memo,
) -> Result<Outlook, E> {
    price_with(price, |quote| outlook_quoted(e, ctx, quote, depth, memo))
}
fn outlook_quoted(
    e: &RulesEmployee,
    ctx: &Context,
    price: &Quote,
    depth: f64,
    memo: &Memo,
) -> Result<Outlook, Stopped> {
    let pool = pool_quoted(e, ctx, price, depth, memo)?;
    let odds = hand_odds(training_luck(e), ctx.management, e.training_boost);
    let open: Vec<usize> =
        (0..5).filter(|&r| pool.0[r].len() as f64 >= CFG.hand_size && odds[r] > 0.0).collect();
    // The odds of the rarities with a hand to deal; 1 when none has (no rows).
    let open_odds = open.iter().fold(0.0, |a, &r| a + odds[r]);
    let norm = if open_odds == 0.0 { 1.0 } else { open_odds };
    let rarities: Vec<RarityOutlook> = open
        .iter()
        .map(|&r| RarityOutlook {
            rarity: Rarity::ALL[r],
            probability: odds[r] / norm,
            cards: pool.0[r].len(),
            value: expected_best(&pool.groups(r), CFG.hand_size),
        })
        .collect();
    Ok(Outlook { value: rarities.iter().fold(0.0, |a, x| a + x.probability * x.value), rarities })
}

fn expected_best_of_hand(vals: &[f64], k: usize) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    if vals.len() <= k {
        return vals.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    }
    fn pick(
        vals: &[f64],
        k: usize,
        start: usize,
        chosen: &mut Vec<f64>,
        sum: &mut f64,
        n: &mut f64,
    ) {
        if chosen.len() == k {
            *sum += chosen.iter().copied().fold(f64::NEG_INFINITY, f64::max);
            *n += 1.0;
            return;
        }
        for i in start..vals.len() {
            chosen.push(vals[i]);
            pick(vals, k, i + 1, chosen, sum, n);
            chosen.pop();
        }
    }
    let (mut sum, mut n) = (0.0, 0.0);
    pick(vals, k, 0, &mut Vec::with_capacity(k), &mut sum, &mut n);
    sum / n
}

/// `expectedTrainingValue`: a rarity roll, then the best of a random hand of
/// that rarity's numeric cards (exact over all hands).
pub fn expected_training_value<E>(
    e: &RulesEmployee,
    ctx: &Context,
    depth: f64,
    price: &Price<E>,
    memo: &Memo,
) -> Result<f64, E> {
    price_with(price, |quote| expected_training_quoted(e, ctx, depth, quote, memo))
}
fn expected_training_quoted(
    e: &RulesEmployee,
    ctx: &Context,
    depth: f64,
    price: &Quote,
    memo: &Memo,
) -> Result<f64, Stopped> {
    let odds = hand_odds(training_luck(e), ctx.management, e.training_boost);
    let mut total = 0.0;
    for (rarity_index, &rarity) in Rarity::ALL.iter().enumerate() {
        let mut cards = Vec::new();
        for c in numeric_cards(rarity) {
            let card = Card::from(c);
            if !offered(e, &card, ctx) {
                continue;
            }
            let v = if price.is_given() {
                price.quote(&card)?
            } else {
                card_value(e, &card, ctx, depth, memo)
            };
            if let Some(v) = v {
                cards.push((card, v));
            }
        }
        let groups = group_values(cards.iter().map(|(c, v)| (c, *v)));
        total += odds[rarity_index]
            * if groups.iter().all(|g| g.len() == 1) {
                let vals: Vec<f64> = groups.iter().map(|g| g[0]).collect();
                expected_best_of_hand(&vals, CFG.hand_size as usize)
            } else {
                expected_best(&groups, CFG.hand_size)
            };
    }
    Ok(total)
}

// --- Hiring and the potential ---

/// A trait that can roll at hire: its chance, value and wage base.
pub struct RolledTrait {
    pub trait_id: Trait,
    pub probability: f64,
    pub value: f64,
    pub wage_base: f64,
}

/// Each trait that can roll for this gender.
pub fn rolled_traits(e: &RulesEmployee, ctx: &Context, gender: &str) -> Vec<RolledTrait> {
    let held = codes_of(e.traits());
    let rollable: Vec<Trait> = TRAITS
        .iter()
        .copied()
        .filter(|&t| {
            let r = t.rule();
            r.weight > 0
                && r.gender.is_none_or(|g| gender_name(g) == gender)
                && !held.iter().any(|h| h.is(t))
                && !held.iter().any(|h| conflicts(h, t))
        })
        .collect();
    let gendered_context = ctx.with_gender(gender);
    let weights = rollable.iter().fold(0.0, |a, t| a + f64::from(t.rule().weight));
    rollable
        .into_iter()
        .map(|t| {
            let result = if t.rule().partner {
                None
            } else {
                Some(trait_value(
                    &Code::Known(t),
                    e,
                    &gendered_context,
                    None,
                    /* held */ false,
                ))
            };
            RolledTrait {
                trait_id: t,
                probability: f64::from(t.rule().weight) / weights,
                value: result.as_ref().and_then(|r| r.value).unwrap_or(0.0),
                wage_base: result.map_or(0.0, |r| r.wage_base),
            }
        })
        .collect()
}
/// `rolledTraitValue`: the average value of one trait rolled at hire.
pub fn rolled_trait_value(e: &RulesEmployee, ctx: &Context, genders: &[String]) -> f64 {
    let n = genders.len() as f64;
    genders.iter().fold(0.0, |a, g| {
        a + rolled_traits(e, ctx, g).iter().fold(0.0, |b, t| b + t.probability * t.value) / n
    })
}
/// The paid flat Production a trait gained at hire gives
/// on day one (0 unless CFG.traitProductionPaid).
pub fn hire_production(t: Trait, age: f64, situation: &Situation) -> f64 {
    if !crate::cfg::trait_production_paid()
        || !has_hourly(t)
        || t.rule().partner
        || unpaid_production(t)
    {
        return 0.0;
    }
    let arg = trait_arguments(t.rule(), None, situation, /* held */ false).swap_remove(0).arg;
    let e = RulesEmployee {
        age,
        production: 0.0,
        traits: Some(Rc::from([Held { code: Code::Known(t), arg }])),
        nationality: situation.nationality.clone(),
        ..RulesEmployee::default()
    };
    ordinary_production(&e, situation, 0.0)
}

/// `potentialValue`: the trainings a potential holds, net of what the same
/// energy earns elsewhere (`alternative`).
pub fn potential_value(
    e: &RulesEmployee,
    ctx: &Context,
    potential: f64,
    alternative: f64,
    training_value: Option<f64>,
    memo: &Memo,
) -> f64 {
    let days = working_days(e);
    if days == 0.0 || potential == 0.0 {
        return 0.0;
    }
    let per_training = match training_value {
        Some(v) => v,
        None => model_only(training_outlook(e, ctx, &Price::Model, 1.0, memo)).value,
    };
    let mut total = 0.0;
    let mut k = 0.0;
    while k < potential {
        total += (per_training * (days - k / e.trainings_per_day).max(0.0) / days - alternative)
            .max(0.0);
        k += 1.0;
    }
    total
}

// --- The game's card profit ---

/// What Rival and Mentor (the employee's and the coworkers') add to the
/// employee's Production today.
fn peer_self_production(e: &RulesEmployee, s: &Situation) -> f64 {
    let Some(peers) = s.peers.as_ref().filter(|p| !p.is_empty()) else {
        return 0.0;
    };
    let mut rows = vec![PeerRow::of(e, s, 0.0)];
    for p in peers.iter() {
        rows.push(PeerRow::of_peer(p, 0.0));
    }
    peer_production(&rows)[0] - rows[0].production.max(1.0)
}

/// Today's output pass (`traitOutputToday`).
struct TodayOutputPass<'a> {
    employee: &'a RulesEmployee,
    situation: &'a Situation,
    held: bool,
    margin: f64,
    production: f64,
    output: f64,
    arg: Option<Rc<str>>,
}
impl TodayOutputPass<'_> {
    fn gain(&self, n: f64) -> f64 {
        if self.held { n } else { happiness_gain(n, self.employee.happiness) }
    }
}
impl HourlyEffects for TodayOutputPass<'_> {
    fn situation(&self) -> &Situation {
        self.situation
    }
    fn held(&self) -> bool {
        self.held
    }
    fn male_coworkers(&self) -> f64 {
        (self.situation.coworkers - self.situation.female_coworkers).max(0.0)
    }
    fn happiness_loss(&self) -> f64 {
        self.employee.happiness_loss
    }
    fn arg(&self) -> Option<&str> {
        self.arg.as_deref()
    }
    fn age(&self) -> f64 {
        self.employee.age
    }
    fn tenure_days(&self) -> f64 {
        self.situation.tenure_days
    }
    fn employed_days(&self) -> f64 {
        self.situation.employed_days
    }
    fn production(&mut self, delta: f64) -> f64 {
        ((self.production + delta).max(1.0) - self.production.max(1.0)) / CFG.output_divisor
            * (1.0 + self.employee.bonus)
            * self.margin
    }
    fn output_percent(&mut self, percent: f64) -> f64 {
        self.output * percent / 100.0 * self.margin
    }
    fn happiness(&mut self, delta: f64) -> f64 {
        self.output * self.gain(delta) / 100.0 * self.margin
    }
    fn responsibility(&mut self, delta: f64) -> f64 {
        self.output * self.gain(CFG.responsibility_happiness * delta) / 100.0 * self.margin
    }
    fn luck(&mut self, _: f64) -> f64 {
        0.0
    }
    fn team_luck(&mut self, _: f64) -> f64 {
        0.0
    }
    fn toolboxes(&mut self, _: f64) -> f64 {
        0.0
    }
    fn wage(&mut self, _: f64) -> f64 {
        0.0
    }
    fn raise(&mut self, _: f64) -> f64 {
        0.0
    }
    fn team_happiness(&mut self, _: f64) -> f64 {
        0.0
    }
    fn team_production(&mut self, _: f64) -> f64 {
        0.0
    }
    fn engine(&mut self) -> f64 {
        0.0
    }
    fn quick_study(&mut self) -> f64 {
        0.0
    }
    fn stat(&mut self, stat: StatArgument, delta: f64) -> f64 {
        match stat {
            StatArgument::Production => self.production(delta),
            StatArgument::Responsibility => self.responsibility(delta),
            StatArgument::Other => 0.0,
        }
    }
}

/// `traitOutputToday`: what a held trait adds to this employee's own output
/// per hour today, in money at `margin` per PP.
fn trait_output_today(
    t: &Held,
    e: &RulesEmployee,
    situation: &Situation,
    margin: f64,
    held: bool,
) -> f64 {
    let Some(known) = t.code.known().filter(|&k| has_hourly(k)) else {
        return 0.0;
    };
    let others = e.with_traits(e.traits().iter().filter(|x| x.code != t.code).cloned().collect());
    let production = ordinary_production(&others, situation, 0.0);
    let mut x = TodayOutputPass {
        employee: e,
        situation,
        held,
        margin,
        production,
        output: points_per_hour(e),
        arg: t.arg.clone(),
    };
    hourly(known, &mut x)
}

/// `gameDailyProfit`: the card's daily profit as the game shows it, at the
/// game's `margin` for the good; None without a margin above 0.
pub fn game_daily_profit(
    e: &RulesEmployee,
    c: &Card,
    context: &Context,
    margin: Option<f64>,
    pp_value: Option<f64>,
) -> Option<f64> {
    let game_trait = matches!(
        c.kind,
        Kind::Habit | Kind::HabitPair | Kind::Rehab | Kind::RehabAll | Kind::Mentoring
    );
    let margin = margin.filter(|&margin| margin > 0.0)?;
    if !(game_trait || matches!(c.kind, Kind::Drill | Kind::Negotiation | Kind::SecondWind)) {
        return None;
    }
    // Without a wage, the pay is the wage expectation at the PP's value. A
    // card keeps a known wage known (`card_outcomes`).
    let pp_value = match (e.wage, pp_value.filter(|&v| v > 0.0)) {
        (None, None) => return None,
        (_, pp_value) => pp_value,
    };
    if c.kind == Kind::Negotiation && !can_negotiate(e, c.drop) {
        return None;
    }
    let wage = |x: &RulesEmployee| match (x.wage, pp_value) {
        (Some(wage), _) => wage,
        (None, Some(pp_value)) => paid_points_per_hour(x) * x.wage_expectation * pp_value,
        (None, None) => unreachable!("without a wage, the PP value is known"),
    };
    let situation = &*context.situation;
    let bonus = e.bonus;
    let peer_money = |next: &RulesEmployee| {
        (peer_self_production(next, situation) - peer_self_production(e, situation))
            / CFG.output_divisor
            * (1.0 + bonus)
            * margin
    };
    if game_trait {
        let outcomes = card_outcomes(e, c, context);
        if outcomes.is_empty() {
            return None;
        }
        let before = e.traits();
        // With the coworkers known, peerMoney prices Rival and Mentor instead.
        let own = |t: &Held| {
            !(situation.peers.is_some() && t.code.known().is_some_and(unpaid_production))
        };
        return Some(outcomes.iter().fold(0.0, |sum, o| {
            let after = o.next.traits();
            let mut money = peer_money(&o.next);
            for t in after {
                if !before.iter().any(|b| b.code == t.code) && own(t) {
                    money +=
                        trait_output_today(t, &o.next, situation, margin, /* held */ false);
                }
            }
            for t in before {
                if !after.iter().any(|a| a.code == t.code) && own(t) {
                    money -= trait_output_today(t, e, situation, margin, /* held */ true);
                }
            }
            sum + o.probability * 24.0 * (money - (wage(&o.next) - wage(e)))
        }));
    }
    let mut output = 0.0;
    if c.kind == Kind::Drill && c.stat == Some(Stat::Production) {
        output = c.delta / CFG.output_divisor * (1.0 + bonus);
    }
    if c.kind == Kind::Drill && c.stat == Some(Stat::Responsibility) {
        output = points_per_hour(e)
            * happiness_gain(CFG.responsibility_happiness * c.delta, e.happiness)
            * 0.01;
    }
    let outcomes = card_outcomes(e, c, context);
    let next = outcomes.first().map_or(e, |o| &o.next);
    Some(24.0 * (output * margin + peer_money(next) - (wage(next) - wage(e))))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(production: f64, rival: bool, mentor: bool) -> PeerRow {
        PeerRow { production, rival, mentor }
    }

    // `trait_value` sums a priced trait's hourly effect: every one but Anchor,
    // which it values apart, has an hourly rule.
    #[test]
    fn priced_traits_have_hourly_rules() {
        for &t in TRAITS {
            if t.rule().priced != Priced::Unpriced && t != Trait::Anchor {
                assert!(has_hourly(t));
            }
        }
    }

    #[test]
    fn odds_without_luck_or_management_are_the_weights() {
        let odds = rarity_odds(0.0, 0.0);
        assert_eq!(odds, [0.55, 0.25, 0.13, 0.05, 0.02]);
        let shifted = rarity_odds(10.0, 3.0);
        assert!((shifted.iter().sum::<f64>() - 1.0).abs() < 1e-12 && shifted[0] < 0.55);
    }

    /// An employee with Luck 4 and 10 days to work, holding `traits`.
    fn lucky(traits: &[Trait]) -> RulesEmployee {
        let held = |&t: &Trait| Held { code: Code::Known(t), arg: None };
        RulesEmployee {
            luck: 4.0,
            age: CFG.retire_age - 10.0,
            traits: Some(traits.iter().map(held).collect()),
            ..RulesEmployee::default()
        }
    }
    /// A context where a toolbox is worth 100 PP.
    fn loot_context(storage_full: bool) -> Context {
        Context {
            toolbox_value: 100.0,
            future_training: false,
            situation: Rc::new(Situation { storage_full, ..Situation::default() }),
            ..Context::default()
        }
    }
    fn close(a: f64, b: f64) {
        assert!((a - b).abs() <= 1e-9 * b.abs().max(1.0), "{a} is not {b}");
    }

    // A point of Luck finds 0.001 toolboxes an hour, as the projection
    // counts them: double for a Scavenger, none with the storage full unless
    // they are a Salvager.
    #[test]
    fn a_luck_drill_counts_the_toolboxes_it_finds() {
        let card = Card::drill(Stat::Luck, 2.0);
        let value = |e: &RulesEmployee, c: &Context| {
            card_value(e, &card, c, 0.0, &Memo::default()).unwrap()
        };
        let (open, full) = (loot_context(false), loot_context(true));
        let hours = hours_left(&lucky(&[]));
        assert!(hours > 0.0);
        close(value(&lucky(&[]), &open), 0.002 * 100.0 * hours);
        close(value(&lucky(&[Trait::Scavenger]), &open), 0.004 * 100.0 * hours);
        close(value(&lucky(&[]), &full), 0.0);
        close(value(&lucky(&[Trait::Salvager]), &full), 0.002 * 100.0 * hours);
        close(value(&lucky(&[]), &Context { toolbox_value: 0.0, ..open.clone() }), 0.0);
        close(hourly_loot(&lucky(&[]), &open), 0.4);
        close(hourly_loot(&lucky(&[Trait::Scavenger]), &open), 0.8);
        close(hourly_loot(&lucky(&[Trait::Scavenger]), &full), 0.0);
    }

    // Two new habits with a positive trait the model doesn't price is worth
    // the other trait; with two such traits, or a negative one, it has no
    // value. Recruiter counts where the context knows the company's hiring.
    #[test]
    fn a_pair_counts_its_priced_trait_when_the_other_is_left_out() {
        let (e, ctx) = (lucky(&[]), loot_context(false));
        let pair = |codes: [Trait; 2]| {
            let card = Card {
                codes: Some(Rc::from(codes.map(Code::Known))),
                ..Card::new(Kind::HabitPair)
            };
            trait_card_value(&e, &card, &ctx, None).unwrap()
        };
        let alone = |t: Trait| trait_value(&Code::Known(t), &e, &ctx, None, false).value.unwrap();
        let (scavenger, salvager) = (alone(Trait::Scavenger), alone(Trait::Salvager));
        assert!(scavenger != 0.0);
        close(pair([Trait::Scavenger, Trait::Trainer]).unwrap(), scavenger);
        close(pair([Trait::Trainer, Trait::Scavenger]).unwrap(), scavenger);
        close(pair([Trait::Scavenger, Trait::Salvager]).unwrap(), scavenger + salvager);
        assert!(pair([Trait::Recruiter, Trait::Trainer]).is_none());
        assert!(pair([Trait::Scavenger, Trait::FlightRisk]).is_none());
        // With the company's hiring known, Recruiter adds its value, 0 included.
        let hiring = |value: f64, codes: [Trait; 2]| {
            let ctx = Context { recruiter_value: Some(value), ..ctx.clone() };
            let card = Card {
                codes: Some(Rc::from(codes.map(Code::Known))),
                ..Card::new(Kind::HabitPair)
            };
            trait_card_value(&e, &card, &ctx, None).unwrap()
        };
        close(hiring(40.0, [Trait::Scavenger, Trait::Recruiter]).unwrap(), scavenger + 40.0);
        close(hiring(40.0, [Trait::Recruiter, Trait::Trainer]).unwrap(), 40.0);
        close(hiring(0.0, [Trait::Recruiter, Trait::Scavenger]).unwrap(), scavenger);
        close(hiring(0.0, [Trait::Recruiter, Trait::Trainer]).unwrap(), 0.0);
    }

    // Scavenger's loot against its -25 % output, and Salvager's with the
    // storage full, each with the other trait counted.
    #[test]
    fn loot_traits_count_toolboxes_as_the_projection_does() {
        let value = |t: Trait, e: &RulesEmployee, c: &Context| {
            trait_value(&Code::Known(t), e, c, None, e.holds(t)).value.unwrap()
        };
        let (open, full) = (loot_context(false), loot_context(true));
        let no_loot = |c: &Context| Context { toolbox_value: 0.0, ..c.clone() };
        let days = working_days(&lucky(&[])).floor();
        let loot = 0.004 * 100.0 * 24.0 * days;
        // Scavenger: its toolboxes on top of the output it costs.
        let cost = value(Trait::Scavenger, &lucky(&[]), &no_loot(&open));
        assert!(cost < 0.0);
        close(value(Trait::Scavenger, &lucky(&[]), &open), cost + loot);
        close(value(Trait::Scavenger, &lucky(&[Trait::Scavenger]), &open), cost + loot);
        let cost_full = value(Trait::Scavenger, &lucky(&[]), &no_loot(&full));
        close(value(Trait::Scavenger, &lucky(&[]), &full), cost_full);
        close(value(Trait::Scavenger, &lucky(&[Trait::Salvager]), &full), cost_full + loot);
        // Salvager: nothing until the storage is full, then every toolbox.
        close(value(Trait::Salvager, &lucky(&[]), &open), 0.0);
        close(value(Trait::Salvager, &lucky(&[]), &full), loot);
        close(value(Trait::Salvager, &lucky(&[Trait::Scavenger]), &full), 2.0 * loot);
        // Gambler's 3 Luck are the holder's own; Lucky Charm's are a coworker's.
        let gamble = value(Trait::Gambler, &lucky(&[]), &no_loot(&open));
        close(value(Trait::Gambler, &lucky(&[]), &open), gamble + 0.75 * loot);
        close(value(Trait::Gambler, &lucky(&[Trait::Scavenger]), &open), gamble + 1.5 * loot);
        close(
            value(Trait::Gambler, &lucky(&[]), &full),
            value(Trait::Gambler, &lucky(&[]), &no_loot(&full)),
        );
        let team = Context {
            situation: Rc::new(Situation { coworkers: 2.0, ..Situation::default() }),
            ..open.clone()
        };
        close(value(Trait::LuckyCharm, &lucky(&[Trait::Scavenger]), &team), 2.0 * 0.75 * loot);
        close(value(Trait::Jinx, &lucky(&[]), &team), -2.0 * 0.5 * loot);
        // Jinx moves the coworkers' Luck: the holder's reported Luck isn't theirs.
        let low = RulesEmployee { luck: 1.0, training_luck: Some(4.0), ..lucky(&[]) };
        let own = RulesEmployee { training_luck: None, ..low.clone() };
        close(value(Trait::Jinx, &low, &team), value(Trait::Jinx, &own, &team));
    }

    /// A context where a toolbox is worth 100 PP, beside `coworkers`.
    fn beside(coworkers: &[Peer], storage_full: bool) -> Context {
        let situation = Situation {
            coworkers: coworkers.len() as f64,
            peers: Some(coworkers.into()),
            storage_full,
            ..Situation::default()
        };
        Context { situation: Rc::new(situation), ..loot_context(storage_full) }
    }
    /// A coworker with Luck `luck`, reported at `reported`, holding `traits`,
    /// who works longer than `lucky`.
    fn coworker(luck: f64, reported: Option<f64>, traits: &[Trait]) -> Peer {
        let model = RulesEmployee {
            luck,
            training_luck: reported,
            age: CFG.retire_age - 20.0,
            ..lucky(traits)
        };
        Peer {
            production: 0.0,
            wage_pp: None,
            model: Some(Rc::new(model)),
            situation: None,
            is_self: false,
        }
    }

    // Lucky Charm and Jinx move each coworker's Luck: the toolboxes count at
    // that coworker's reported Luck, never below 1, with their own Scavenger
    // and Salvager.
    #[test]
    fn charm_and_jinx_count_each_coworkers_luck() {
        let value = |t: Trait, e: &RulesEmployee, c: &Context| {
            trait_value(&Code::Known(t), e, c, None, e.holds(t)).value.unwrap()
        };
        let days = working_days(&lucky(&[])).floor();
        // A point of Luck's finds over the working life.
        let point = 0.001 * 100.0 * 24.0 * days;
        let holder = RulesEmployee { luck: 1.0, ..lucky(&[]) };
        // Gained beside a coworker reported at 6: 2 points; at 2: 1, the
        // game showing no less than 1.
        let six = value(Trait::Jinx, &holder, &beside(&[coworker(6.0, None, &[])], false));
        let two = value(Trait::Jinx, &holder, &beside(&[coworker(4.0, Some(2.0), &[])], false));
        close(six, -2.0 * point);
        close(two, -point);
        // Held beside a coworker with Luck 3 reported at 1: the Jinx is in
        // the 1, so it costs the 2 points down from 3.
        let jinxed = RulesEmployee { luck: 1.0, ..lucky(&[Trait::Jinx]) };
        let low = beside(&[coworker(3.0, Some(1.0), &[])], false);
        close(value(Trait::Jinx, &jinxed, &low), -2.0 * point);
        // A Scavenger coworker finds twice as many; with the storage full
        // only a Salvager coworker finds any.
        let scavenger = beside(&[coworker(6.0, None, &[Trait::Scavenger])], false);
        close(value(Trait::LuckyCharm, &holder, &scavenger), 2.0 * 3.0 * point);
        let full = beside(&[coworker(6.0, None, &[])], true);
        close(value(Trait::LuckyCharm, &holder, &full), 0.0);
        let salvager = beside(&[coworker(6.0, None, &[Trait::Salvager])], true);
        close(value(Trait::LuckyCharm, &holder, &salvager), 3.0 * point);
        // Without their Luck (no coworkers known, or one known only by
        // Production) each coworker loses 2 points or gains 3, at factor 1.
        let team = Context {
            situation: Rc::new(Situation { coworkers: 2.0, ..Situation::default() }),
            ..loot_context(false)
        };
        close(value(Trait::Jinx, &holder, &team), -2.0 * 2.0 * point);
        close(value(Trait::LuckyCharm, &holder, &team), 2.0 * 3.0 * point);
        let unknown = Peer { production: 5.0, model: None, ..coworker(6.0, None, &[]) };
        close(value(Trait::Jinx, &holder, &beside(&[unknown], false)), -2.0 * point);
    }

    /// Luck 4 beside a Lucky Charm (the game reports 7), and Luck 7 with
    /// nothing reported.
    fn charmed_and_seven(traits: &[Trait]) -> (RulesEmployee, RulesEmployee) {
        let charmed = RulesEmployee { training_luck: Some(7.0), ..lucky(traits) };
        let seven = RulesEmployee { luck: 7.0, ..lucky(traits) };
        (charmed, seven)
    }
    fn held_value(t: Trait, e: &RulesEmployee, c: &Context) -> f64 {
        trait_value(&Code::Known(t), e, c, None, e.holds(t)).value.unwrap()
    }

    // The game finds toolboxes at the Luck it reports: coworkers' Lucky Charm
    // and Jinx and their own Gambler count.
    #[test]
    fn scavenger_finds_toolboxes_at_the_reported_luck() {
        let open = loot_context(false);
        assert!(open.toolbox_value > 0.0);
        let (charmed, seven) = charmed_and_seven(&[]);
        let value = held_value(Trait::Scavenger, &charmed, &open);
        close(value, held_value(Trait::Scavenger, &seven, &open));
        assert!(value > held_value(Trait::Scavenger, &lucky(&[]), &open));
        let (charmed, seven) = charmed_and_seven(&[Trait::Scavenger]);
        close(hourly_loot(&charmed, &open), hourly_loot(&seven, &open));
    }

    #[test]
    fn salvager_finds_toolboxes_at_the_reported_luck() {
        let full = loot_context(true);
        assert!(full.toolbox_value > 0.0);
        let (charmed, seven) = charmed_and_seven(&[]);
        let value = held_value(Trait::Salvager, &charmed, &full);
        close(value, held_value(Trait::Salvager, &seven, &full));
        assert!(value > held_value(Trait::Salvager, &lucky(&[]), &full));
    }

    // The game shows Luck, and finds toolboxes, rolls Long shot and deals
    // rarity at it, never under 1: a loss counts only down to 1.
    #[test]
    fn retrain_out_of_luck_at_the_floor_loses_nothing() {
        let ctx = Context { future_training: true, ..loot_context(false) };
        let drill = |e: &RulesEmployee, delta: f64| {
            card_value(e, &Card::drill(Stat::Luck, delta), &ctx, 0.0, &Memo::default()).unwrap()
        };
        // Luck 3 beside a Jinx: the game reports 1, and 1 after Retrain's 2.
        let jinxed = RulesEmployee {
            luck: 3.0,
            training_luck: Some(1.0),
            potential_left: 4.0,
            ..lucky(&[])
        };
        close(drill(&jinxed, -2.0), 0.0);
        // Reported 2: Retrain's 2 take one point, as a loss of 1 does.
        let two = RulesEmployee { training_luck: Some(2.0), ..jinxed.clone() };
        assert!(drill(&two, -1.0) < 0.0);
        close(drill(&two, -2.0), drill(&two, -1.0));
    }

    #[test]
    fn burnout_takes_luck_down_to_the_floor_only() {
        // Reported Luck 2, 60 days in: Burnout's -3 leaves 1, one point lost.
        let situation = Situation { tenure_days: 60.0, ..Situation::default() };
        let ctx = Context { situation: Rc::new(situation), ..loot_context(false) };
        let no_loot = Context { toolbox_value: 0.0, ..ctx.clone() };
        let e = RulesEmployee { training_luck: Some(2.0), ..lucky(&[]) };
        let value = |c: &Context| {
            trait_value(&Code::Known(Trait::Burnout), &e, c, None, false).value.unwrap()
        };
        let point = 0.001 * 100.0 * 24.0 * working_days(&e).floor();
        close(value(&ctx) - value(&no_loot), -point);
    }

    // The sum of Luck can sit below 1 (Luck 1 beside a Jinx is -1): a gain
    // counts only what it lifts the shown Luck above 1.
    #[test]
    fn a_gain_below_the_floor_counts_what_it_lifts_above_it() {
        let ctx = Context { future_training: true, ..loot_context(false) };
        let drill = |e: &RulesEmployee, delta: f64| {
            card_value(e, &Card::drill(Stat::Luck, delta), &ctx, 0.0, &Memo::default()).unwrap()
        };
        let below = RulesEmployee {
            luck: 1.0,
            training_luck: Some(-1.0),
            potential_left: 4.0,
            ..lucky(&[])
        };
        let at_one = RulesEmployee { training_luck: Some(1.0), ..below.clone() };
        close(drill(&below, 2.0), 0.0);
        assert!(drill(&at_one, 1.0) > 0.0);
        // +3 from -1 finds the toolboxes +1 from 1 does (their later hands
        // differ: a Long shot on Luck is worth less from -1).
        let finds = |e: &RulesEmployee, delta: f64| {
            hourly_gain(e, &Card::drill(Stat::Luck, delta), &loot_context(false)).unwrap()
        };
        assert!(finds(&at_one, 1.0) > 0.0);
        close(finds(&below, 3.0), finds(&at_one, 1.0));
    }

    // A held trait's own Luck is in the reported total: it is worth the
    // total with it against the total without it, each at least 1.
    #[test]
    fn a_held_trait_counts_its_luck_from_the_total_without_it() {
        let found = |t: Trait, e: &RulesEmployee, c: &Context| {
            held_value(t, e, c) - held_value(t, e, &Context { toolbox_value: 0.0, ..c.clone() })
        };
        let open = loot_context(false);
        let point = 0.001 * 100.0 * 24.0 * working_days(&lucky(&[])).floor();
        // Luck 1 beside a Jinx, with Gambler: reported 2, and 1 without Gambler.
        let gambler =
            RulesEmployee { luck: 1.0, training_luck: Some(2.0), ..lucky(&[Trait::Gambler]) };
        close(found(Trait::Gambler, &gambler, &open), point);
        // Luck 3 with Burnout, 60 days in: the sum is 0, shown 1, against 3
        // without Burnout.
        let situation = Situation { tenure_days: 60.0, ..Situation::default() };
        let late = Context { situation: Rc::new(situation), ..open.clone() };
        let burnt =
            RulesEmployee { luck: 3.0, training_luck: Some(0.0), ..lucky(&[Trait::Burnout]) };
        close(found(Trait::Burnout, &burnt, &late), -2.0 * point);
    }

    #[test]
    fn the_toolbox_chance_has_no_cap() {
        assert_eq!(toolbox_rate(-3.0), 0.0);
        // Luck 27 with Scavenger: 5.4 % an hour.
        assert!((toolbox_rate(27.0) * 2.0 - 0.054).abs() < 1e-15);
        assert!((toolbox_rate(1000.0) - 1.0).abs() < 1e-12);
    }

    #[test]
    fn peer_effects_use_the_frozen_comparison() {
        let plain = peer_production(&[
            row(10.0, false, false),
            row(12.0, false, false),
            row(8.0, false, false),
        ]);
        assert_eq!(plain, vec![10.0, 12.0, 8.0]);
        // Rival with a stronger coworker +3, Mentor -1 with a weaker one and
        // +2 to each weaker coworker.
        let peers = peer_production(&[
            row(10.0, true, false),
            row(12.0, false, true),
            row(8.0, false, false),
        ]);
        assert_eq!(peers, vec![15.0, 11.0, 10.0]);
        assert_eq!(peer_production(&[row(5.0, false, true)]), vec![5.0]);
    }

    #[test]
    fn second_wind_stays_within_the_potential_cap() {
        let wind = |gain| Card { gain, ..Card::new(Kind::SecondWind) };
        let e = RulesEmployee { potential_max: Some(13.0), ..RulesEmployee::default() };
        assert!(card_outcomes(&e, &wind(3.0), &Context::default()).is_empty());
        let o = card_outcomes(&e, &wind(2.0), &Context::default());
        let set: Vec<(&str, f64)> = o[0].set.iter().map(|c| (c.name, c.value)).collect();
        assert_eq!(set, vec![("potentialLeft", 5.0), ("potentialMax", 15.0)]);
        assert!(card_outcomes(&e, &wind(1.5), &Context::default()).is_empty());
    }

    #[test]
    fn a_production_drill_moves_the_wage_with_paid_production() {
        let e = RulesEmployee { wage: Some(0.75), ..RulesEmployee::default() };
        let o = card_outcomes(&e, &Card::drill(Stat::Production, 1.0), &Context::default());
        assert_eq!(o.len(), 1);
        assert_eq!(o[0].next.production, 4.0);
        assert_eq!(o[0].next.wage, Some(1.0));
        assert_eq!(o[0].next.wage_expectation, 1.0);
    }

    #[test]
    fn a_fractional_working_life_counts_its_whole_days() {
        let patriot = |retire_in_days| {
            let e = RulesEmployee { retire_in_days: Some(retire_in_days), ..Default::default() };
            trait_value(&Code::Known(Trait::Patriot), &e, &Context::default(), None, false).value
        };
        assert_eq!(patriot(2.5), patriot(2.0));
        assert!(patriot(2.0).is_some_and(|v| v > 0.0));
    }

    // A hand of single cards is `expected_max`; a group is a card drawn
    // evenly within it.
    #[test]
    fn expected_best_draws_within_groups() {
        let vals = [1.0, 4.0, 2.0, 8.0, 5.0];
        let single: Vec<Vec<f64>> = vals.iter().map(|&v| vec![v]).collect();
        assert!((expected_best(&single, 3.0) - expected_max(&vals, 3.0)).abs() < 1e-12);
        // Both groups are dealt: max(either of 0 and 10, 5) = 7.5.
        assert!((expected_best(&[vec![0.0, 10.0], vec![5.0]], 3.0) - 7.5).abs() < 1e-12);
        // Two of three groups: {a, b} 6, {a, c} 6.5, {b, c} 6.
        let three = [vec![0.0, 10.0], vec![5.0], vec![6.0]];
        let want = (7.5 + 8.0 + 6.0) / 3.0;
        assert!((expected_best(&three, 2.0) - want).abs() < 1e-12);
    }

    #[test]
    fn double_down_takes_common_out() {
        let plain = rarity_odds(2.0, 5.0);
        let boosted = hand_odds(2.0, 5.0, true);
        assert_eq!(boosted[0], 0.0);
        assert!((boosted.iter().sum::<f64>() - 1.0).abs() < 1e-12);
        assert!((boosted[2] / boosted[1] - plain[2] / plain[1]).abs() < 1e-12);
    }

    #[test]
    fn long_shot_hits_by_luck() {
        let e = RulesEmployee { luck: 3.0, ..RulesEmployee::default() };
        let card = Card { stat: Some(Stat::Production), delta: 3.0, ..Card::new(Kind::LongShot) };
        let outcomes = card_outcomes(&e, &card, &Context::default());
        assert_eq!(outcomes.len(), 2);
        assert!((outcomes[0].probability - 0.33).abs() < 1e-12);
        assert_eq!(outcomes[0].next.production, e.production + 3.0);
        assert_eq!(outcomes[1].next.production, e.production);
        let lucky = RulesEmployee { luck: 25.0, ..e };
        assert_eq!(long_shot_chance(&lucky), CFG.cards.long_shot_chance_max);
    }

    #[test]
    fn cram_and_health_kick_are_dealt_by_the_rules() {
        let ctx = Context::default();
        let cram = Card { stat: Some(Stat::Luck), delta: 3.0, ..Card::new(Kind::Cram) };
        let none_left = RulesEmployee { potential_left: 0.0, ..RulesEmployee::default() };
        assert!(card_outcomes(&none_left, &cram, &ctx).is_empty());
        let e = RulesEmployee {
            potential_left: 2.0,
            potential_max: Some(8.0),
            ..RulesEmployee::default()
        };
        let after = &card_outcomes(&e, &cram, &ctx)[0].next;
        assert_eq!((after.potential_left, after.potential_max), (1.0, Some(7.0)));
        let kick = Card { delta: 1.0, ..Card::new(Kind::HealthKick) };
        let young = RulesEmployee { age: 18.0, ..RulesEmployee::default() };
        assert!(!offered(&young, &kick, &ctx));
        let spent = RulesEmployee { health_kick_years: 10.0, ..RulesEmployee::default() };
        assert!(!offered(&spent, &kick, &ctx));
        let kicked = &card_outcomes(&RulesEmployee::default(), &kick, &ctx)[0].next;
        assert_eq!((kicked.age, kicked.health_kick_years), (29.0, 1.0));
    }

    #[test]
    fn long_shot_reads_luck_as_training_does() {
        let e = RulesEmployee { luck: 4.0, training_luck: Some(7.0), ..RulesEmployee::default() };
        assert!((long_shot_chance(&e) - 0.37).abs() < 1e-12);
        let own = RulesEmployee { training_luck: None, ..e.clone() };
        assert!((long_shot_chance(&own) - 0.34).abs() < 1e-12);
        let drill = Card { stat: Some(Stat::Luck), delta: 1.0, ..Card::new(Kind::Drill) };
        let outcome = &card_outcomes(&e, &drill, &Context::default())[0];
        assert_eq!((outcome.next.luck, outcome.next.training_luck), (5.0, Some(8.0)));
        let set: Vec<(&str, f64)> = outcome.set.iter().take(2).map(|c| (c.name, c.value)).collect();
        assert_eq!(set, vec![("luck", 5.0), ("trainingLuck", 8.0)]);
    }

    #[test]
    fn fresh_hands_are_dealt_at_the_reported_luck() {
        let ctx = Context::default();
        let odds = |e: &RulesEmployee| -> Vec<f64> {
            let outlook =
                model_only(training_outlook(e, &ctx, &Price::Model, 1.0, &Memo::default()));
            outlook.rarities.iter().map(|r| r.probability).collect()
        };
        let charmed =
            RulesEmployee { luck: 4.0, training_luck: Some(7.0), ..RulesEmployee::default() };
        let lucky = RulesEmployee { luck: 7.0, training_luck: None, ..charmed.clone() };
        let plain = RulesEmployee { training_luck: None, ..charmed.clone() };
        assert_eq!(odds(&charmed), odds(&lucky));
        assert_ne!(odds(&charmed), odds(&plain));
    }

    /// What a Luck gain of `delta` adds to the later hands, spelled out:
    /// each later training is dealt at the new Luck from the hands priced
    /// now, their Long shots worth `scale` times as much, and is discounted
    /// to the working days left when it comes.
    fn luck_gain_with_long_shots(e: &RulesEmployee, delta: f64, scale: f64) -> f64 {
        let ctx = Context::default();
        let no_future = Context { future_training: false, ..ctx.clone() };
        let mut now = model_only(card_pool(e, &no_future, &Price::Model, 0.0, &Memo::default()));
        now.0[1].retain(|c| c.card.kind != Kind::Reroll);
        let mut later = now.clone();
        let long_shots = later.0.iter_mut().flatten().filter(|c| c.card.kind == Kind::LongShot);
        let mut count = 0;
        for c in long_shots {
            c.value *= scale;
            count += 1;
        }
        assert_eq!(count, 3, "a Long shot for each stat");
        let luck = e.training_luck.unwrap();
        let gain = reroll_value(&later, luck + delta, ctx.management, false)
            - reroll_value(&now, luck, ctx.management, false);
        let days = working_days(e);
        (1..=e.potential_left as usize)
            .map(|k| gain * (days - k as f64 / e.trainings_per_day).max(0.0) / days)
            .sum()
    }

    fn reported(luck: f64) -> RulesEmployee {
        RulesEmployee {
            luck: luck - 3.0,
            training_luck: Some(luck),
            potential_left: 4.0,
            ..RulesEmployee::default()
        }
    }

    #[test]
    fn a_luck_gain_reprices_later_long_shots() {
        // Reported Luck 9 (their own 6 beside a Lucky Charm): Long shot hits
        // 39% now, and 40% in every hand after a +1 Luck drill.
        let e = reported(9.0);
        let value = future_luck_value(&e, 1.0, &Context::default(), &Memo::default());
        let rarity_only = luck_gain_with_long_shots(&e, 1.0, 1.0);
        close(value, luck_gain_with_long_shots(&e, 1.0, 0.40 / 0.39));
        assert!(value > rarity_only, "{value} against {rarity_only}");
    }

    #[test]
    fn a_luck_gain_adds_no_long_shot_past_its_cap() {
        // Reported Luck 10: Long shot is at 40% already.
        let e = reported(10.0);
        let memo = Memo::default();
        let value = future_luck_value(&e, 1.0, &Context::default(), &memo);
        close(value, luck_gain_with_long_shots(&e, 1.0, 1.0));
        // From 9, +2 Luck takes Long shot to 40%, not 41%; a memo kept
        // for one gain prices another at its own chance.
        let e = reported(9.0);
        let memo = Memo::default();
        let one = future_luck_value(&e, 1.0, &Context::default(), &memo);
        let two = future_luck_value(&e, 2.0, &Context::default(), &memo);
        close(one, luck_gain_with_long_shots(&e, 1.0, 0.40 / 0.39));
        close(two, luck_gain_with_long_shots(&e, 2.0, 0.40 / 0.39));
    }

    #[test]
    fn a_luck_point_adds_a_point_to_later_long_shots() {
        // Reported Luck 5: one point on 35%, about a thirtieth more of each
        // later Long shot's value.
        let e = reported(5.0);
        let value = future_luck_value(&e, 1.0, &Context::default(), &Memo::default());
        close(value, luck_gain_with_long_shots(&e, 1.0, 0.36 / 0.35));
        let rarity_only = luck_gain_with_long_shots(&e, 1.0, 1.0);
        assert!(value > rarity_only, "{value} against {rarity_only}");
    }

    #[test]
    fn study_buddy_stops_at_the_coworkers_limit() {
        let ctx = Context {
            situation: Rc::new(Situation {
                coworker_ids: Rc::from([Rc::from("a"), Rc::from("b")]),
                study_buddy_received: Rc::from([(Rc::from("a"), 2.0)]),
                ..Situation::default()
            }),
            ..Context::default()
        };
        let card = |id: &str| Card {
            stat: Some(Stat::Production),
            delta: CFG.cards.study_buddy_gain,
            coworker: Some(Rc::from(id)),
            ..Card::new(Kind::StudyBuddy)
        };
        let e = RulesEmployee::default();
        assert!(offered(&e, &card("a"), &ctx));
        let after = &card_outcomes(&e, &card("a"), &ctx)[0].next;
        assert_eq!(after.study_buddy_given_to("a"), 1.0);
        assert!(!offered(after, &card("a"), &ctx));
        assert!(offered(after, &card("b"), &ctx));
    }
}
