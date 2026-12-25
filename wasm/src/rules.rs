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
use crate::hash::{FastHasher, FastMap};
use crate::hourly::{HourlyEffects, StatArgument, has_hourly, hourly, own_luck};
use crate::model::{
    Card, Code, Context, Coworker, Energy, Held, Kind, Peer, RulesEmployee, Situation,
};
use crate::snapshot::Truthy;
use crate::sort::sort_numbers;
use crate::traits::{ArgumentKind, CONFLICTS, Polarity, Priced, Rule, TRAITS, Trait};
use serde::ser::{SerializeMap, SerializeStruct};
use serde::{Deserialize, Serialize, Serializer};
use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::convert::Infallible;
use std::hash::Hasher;
use std::rc::Rc;
use wasm_bindgen::JsCast;
use wasm_bindgen::prelude::*;

// --- The wage and the working life ---

/// `workingDays`.
pub fn working_days(e: &RulesEmployee) -> f64 {
    e.retire_in_days.unwrap_or(CFG.retire_age - e.age).max(0.0)
}
/// The days of the working life the employee is still away: they train and
/// reach their coworkers, but earn nothing.
pub fn away_days(e: &RulesEmployee) -> f64 {
    (e.away_hours / 24.0).min(working_days(e))
}
/// The hours of the working life they work: all of them but those away.
pub fn hours_left(e: &RulesEmployee) -> f64 {
    (working_days(e) - away_days(e)) * 24.0
}
/// What something worth `value` now, over the hours left to work
/// (`hours_left`), is worth `at` days from now: its part for the hours still
/// to come then. It loses nothing before an absence ends; 0 for someone who
/// retires first.
pub fn worth_at(e: &RulesEmployee, value: f64, at: f64) -> f64 {
    let (days, away) = (working_days(e), away_days(e));
    if days <= away { 0.0 } else { value * (days - at.max(away)).max(0.0) / (days - away) }
}
/// The share of the hours left to work still to come `at` days from now.
pub fn share_left(e: &RulesEmployee, at: f64) -> f64 {
    worth_at(e, 1.0, at)
}
/// The parts of a value that coming later takes from in their own way: what
/// it does for the coworkers (`team`), which goes on while the employee is
/// away, and a Health kick's (`whole`), whose day comes at the end of the
/// working life whenever the card is taken.
#[derive(Clone, Copy, Default, PartialEq, Debug, serde::Deserialize)]
pub struct Apart {
    pub team: f64,
    pub whole: f64,
}
impl Apart {
    fn is_none(&self) -> bool {
        self.team == 0.0 && self.whole == 0.0
    }
    fn plus(self, other: Apart) -> Apart {
        Apart { team: self.team + other.team, whole: self.whole + other.whole }
    }
    fn scaled(self, by: f64) -> Apart {
        Apart { team: self.team * by, whole: self.whole * by }
    }
}

/// A later card's or hand's value were it taken now, and the parts of it
/// set apart (`Apart`); the rest is earned over the hours left to work.
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct Worth {
    pub value: f64,
    pub apart: Apart,
}
impl Worth {
    /// A value all earned over the hours left to work.
    pub fn worked(value: f64) -> Worth {
        Worth { value, apart: Apart::default() }
    }
    /// What it is worth taken `at` days from now (`worth_at` for the part
    /// worked for).
    pub fn on(self, e: &RulesEmployee, at: f64) -> f64 {
        let Apart { team, whole } = self.apart;
        if self.apart.is_none() {
            return worth_at(e, self.value, at);
        }
        let days = working_days(e);
        if at >= days {
            return 0.0;
        }
        worth_at(e, self.value - team - whole, at) + team * (days - at) / days + whole
    }
    fn plus(self, other: Worth) -> Worth {
        Worth { value: self.value + other.value, apart: self.apart.plus(other.apart) }
    }
    fn scaled(self, by: f64) -> Worth {
        Worth { value: self.value * by, apart: self.apart.scaled(by) }
    }
    fn minus(self, other: Worth) -> Worth {
        self.plus(other.scaled(-1.0))
    }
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

/// Traits whose hourly effect can change the ordinary Production
/// (`ordinary_production`), what Rival and Mentor compare.
fn moves_ordinary_production(t: Trait) -> bool {
    use Trait::*;
    matches!(
        t,
        Bully
            | Burnout
            | Comic
            | Cosmopolitan
            | Craftsman
            | DiamondInTheRough
            | EarlyBloomer
            | Expat
            | Homesick
            | Laborer
            | LateBloomer
            | Patriot
            | Specialist
            | WornOut
            | Xenophobe
    )
}

/// The tools' part of the bonus over `line` against today's, as timed
/// bonus changes: today's tool (`today`, its bonus) and what it adds
/// end, and each stretch of the line adds its bonus (and `handy`, the
/// points a trait adds to any tool) while it lasts; `bare` is what a trait
/// adds without a tool.
pub fn tool_events(
    today: Option<f64>,
    line: &[crate::model::ToolStretch],
    handy: f64,
    bare: f64,
) -> Vec<crate::model::ProductionEvent> {
    let mut events = Vec::new();
    // At hour 0: today's part goes, the bare part and the stretches that
    // start now come.
    let mut now = today.map_or(bare, |b| b + handy) - bare;
    for &crate::model::ToolStretch(from, to, bonus) in line {
        if !(to > from) {
            continue;
        }
        let v = bonus + handy - bare;
        if from <= 0.0 {
            now -= v;
        } else {
            events.push(crate::model::ProductionEvent { delta: -v, hours_left: from });
        }
        events.push(crate::model::ProductionEvent { delta: v, hours_left: to });
    }
    if now != 0.0 {
        events.insert(0, crate::model::ProductionEvent { delta: now, hours_left: 0.0 });
    }
    events
}

/// `careerBonus`: the average bonus over the hours left to work. An event
/// counts for the part of them it lasts: for none if it ends before the
/// employee is back from an absence. Specialization comes `rate` points a
/// day, less the days the absence misses.
pub fn career_bonus(e: &RulesEmployee, rate: f64) -> f64 {
    let (life, away) = (working_days(e), away_days(e));
    let days = life - away;
    let mut events = 0.0;
    for event in e.events.iter().chain(e.tool_events.iter()) {
        let lasts = (event.hours_left - away * 24.0).max(0.0);
        let share = if days != 0.0 { (lasts / (days * 24.0)).min(1.0) } else { 0.0 };
        events += event.delta / 100.0 * (share - 1.0);
    }
    let bonus = e.bonus + events;
    let room = (CFG.specialization_max - e.specialization).max(0.0);
    if days == 0.0 || room == 0.0 {
        return bonus;
    }
    let mut extra = 0.0;
    let mut k = 0.0;
    while k < life {
        let worked = if k < away { ((k + 1.0).min(life) - away).max(0.0) } else { 1.0 };
        extra += room.min((k - e.missed_days) * rate) * worked;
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

/// The base expectation Negotiation lowers.
fn negotiation_base(e: &RulesEmployee) -> f64 {
    e.negotiation_expectation.unwrap_or(e.wage_expectation / wage_trait_multiplier(e))
}
/// How far Negotiation can still lower the base expectation.
pub fn negotiation_room(e: &RulesEmployee) -> f64 {
    (negotiation_base(e) - CFG.wage_floor).max(0.0)
}
/// Negotiation and Long contract, the cards that lower the expectation.
pub fn lowers_expectation(kind: Kind) -> bool {
    matches!(kind, Kind::Negotiation | Kind::LongContract)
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
/// The share of the day from `day` on that coworker `p` is back at work:
/// while they are away, nothing a trait does for them earns anything. They
/// count as a coworker all the same.
fn presence(p: &Peer, day: f64) -> f64 {
    p.model.as_ref().map_or(1.0, |m| (day + 1.0 - m.away_hours / 24.0).clamp(0.0, 1.0))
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
    // Held traits that move none of it read nothing of the situation.
    if !e.traits().iter().any(|h| h.code.known().is_some_and(moves_ordinary_production)) {
        return e.production;
    }
    let patched;
    let s = match &situation.peers {
        Some(peers) => {
            let active: Vec<&Peer> = peers.iter().filter(|p| is_active(p, day)).collect();
            let coworkers = active.len() as f64;
            let mut nationality = None;
            if let Some(n) = e.nationality.as_ref().or(situation.nationality.as_ref())
                && active.iter().all(|p| p.model.as_ref().is_some_and(|m| m.nationality.is_some()))
            {
                // Every active peer has a model here, so none is skipped.
                let models = active.iter().filter_map(|p| p.model.as_deref());
                nationality = Some(nationality_situation(n, models));
            }
            // A situation that already says so is read as it is.
            let same = |a: f64, b: f64| a.to_bits() == b.to_bits();
            if same(situation.coworkers, coworkers)
                && nationality.is_none_or(|n| {
                    situation.same_nationality_coworkers == Some(n.same_nationality_coworkers)
                        && same(situation.other_nationalities, n.other_nationalities)
                })
            {
                situation
            } else {
                let mut with_peers = situation.clone();
                with_peers.coworkers = coworkers;
                if let Some(n) = nationality {
                    n.apply(&mut with_peers);
                }
                patched = with_peers;
                &patched
            }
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
    /// The part of the value the coworkers have of it.
    pub team: f64,
    pub note: Note,
}

impl TraitResult {
    fn flat(value: Option<f64>, note: Note) -> TraitResult {
        TraitResult { value, outcomes: Vec::new(), wage_base: 0.0, team: 0.0, note }
    }
}

/// A day's patch of the situation from the known coworkers.
#[derive(Clone, Copy)]
struct SituationPatch {
    coworkers: f64,
    /// The women among them, when every one's gender is known.
    female_coworkers: Option<f64>,
    nationality: Option<NationalitySituation>,
    standing: ProductionStanding,
}
impl SituationPatch {
    fn apply(&self, s: &mut Situation) {
        s.coworkers = self.coworkers;
        if let Some(female) = self.female_coworkers {
            s.female_coworkers = female;
        }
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
    /// Their output points an hour before bonuses, which a point of their
    /// happiness raises by 1%; those of someone away only for the part of
    /// the day they are back (`presence`).
    happiness_points: f64,
    /// Rival's or Mentor's change to the roster's Production, settled with
    /// the day's standing, each coworker's for the part of the day they
    /// work, and the employee's own part of it.
    peer_production: Option<(f64, f64)>,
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
    /// The known coworkers' output points a team happiness effect raises
    /// (`PeerStretch::happiness_points`); None without them.
    happiness_points: Option<f64>,
    /// The output points the trait's own Production adds this hour, which
    /// its own happiness scales too.
    own_points: f64,
    /// What the trait does for the coworkers this hour, which goes on while
    /// the employee is away.
    team: f64,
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
    /// The output points a point of the employee's own happiness raises by
    /// 1%: with the Production the trait adds this hour, or, held, without
    /// it (it is in `points_per_hour` already).
    fn happy_points(&self) -> f64 {
        self.points_per_hour + if self.held { -self.own_points } else { self.own_points }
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
        self.own_points += points;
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
        self.happy_points() * self.sell_ratio * self.gain(delta, self.employee.happiness) / 100.0
    }
    fn responsibility(&mut self, delta: f64) -> f64 {
        self.happy_points()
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
                    Some(m) => presence(p, self.day) * coworker_luck_finds(m, s, delta, self.held),
                    None => unknown_coworker_luck_finds(s, delta),
                })
                .fold(0.0, |a, f| a + f),
            None => s.coworkers * unknown_coworker_luck_finds(s, delta),
        };
        let value = finds * self.context.toolbox_value;
        self.team += value;
        value
    }
    fn wage(&mut self, factor: f64) -> f64 {
        -paid_points_per_hour(self.employee) * self.employee.wage_expectation * factor
    }
    fn raise(&mut self, raises: f64) -> f64 {
        -paid_points_per_hour(self.employee) * 0.02 * raises * wage_trait_multiplier(self.employee)
    }
    fn team_happiness(&mut self, delta: f64) -> f64 {
        let gain = self.gain(delta, self.situation.coworker_happiness) / 100.0;
        let value = match self.happiness_points {
            Some(points) => points * self.sell_ratio * gain,
            None => self.happiness_recipients * self.coworker_base * gain,
        };
        self.team += value;
        value
    }
    fn team_production(&mut self, delta: f64) -> f64 {
        let n = if self.situation.peers.is_some() {
            self.situation.weaker_count
        } else if self.situation.weaker_coworker {
            1.0
        } else {
            0.0
        };
        let value = n * delta / CFG.output_divisor * (1.0 + self.bonus) * self.sell_ratio;
        self.team += value;
        value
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
        // The day someone returns is a stretch of its own (`presence`).
        if m.away_hours > 0.0 {
            retire.extend([(m.away_hours / 24.0).floor(), (m.away_hours / 24.0).ceil()]);
        }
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
        let reached = |r: usize| {
            t != Trait::Comic
                || !active.iter().all(|p| p.model.as_ref().is_some_and(|m| m.traits.is_some()))
                || !(0..active.len()).any(|o| {
                    o != r && active[o].model.as_ref().is_some_and(|m| m.holds(Trait::Comic))
                })
        };
        let (mut happiness_recipients, mut happiness_points) = (0.0, 0.0);
        for (r, production) in productions.iter().enumerate() {
            if reached(r) {
                happiness_recipients += 1.0;
                happiness_points +=
                    presence(active[r], day) * production.max(1.0) / CFG.output_divisor;
            }
        }
        let female_coworkers = active
            .iter()
            .map(|p| p.female)
            .try_fold(0.0, |n, female| female.map(|f| n + if f { 1.0 } else { 0.0 }));
        let mut patch = SituationPatch {
            coworkers: productions.len() as f64,
            female_coworkers,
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
            let works = std::iter::once(1.0).chain(active.iter().map(|p| presence(p, day)));
            let all =
                works.zip(with.iter().zip(&without)).fold(0.0, |v, (w, (p, q))| v + w * (p - q));
            settled = Some((all, with[0] - without[0]));
            *situation = saved;
        }
        stretch.peers = Some(PeerStretch {
            patch,
            happiness_recipients,
            happiness_points,
            peer_production: settled,
        });
    }
    stretches[steps[day_index]] = Some(stretch);
    stretch
}

/// `traitValue`: the PP a trait adds over the working life; `held` prices
/// having it now (Rehab is minus that). While the employee is away, only
/// what it does for the coworkers counts, and for a coworker who is away
/// nothing until they are back. A trait that works only alone is charged
/// the seats it keeps empty (`Context::alone_cost`) on each day it works,
/// and works on none where the seats are kept filled.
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
    let away = e.away_hours;
    let steps = peer_steps(e, &situation, n);
    let others = match &e.traits {
        Some(ts) => e.with_traits(ts.iter().filter(|h| !h.code.is(t)).cloned().collect()),
        None => e.clone(),
    };
    let mut stretches: Vec<Option<Stretch>> = vec![None; n];
    let arguments = trait_arguments(rule, arg, &situation, held);
    let male_coworkers = (situation.coworkers - situation.female_coworkers).max(0.0);
    let happiness_recipients = situation.coworkers;
    let (holds_tool, tool_hours) = (situation.has_tool, situation.tool_hours);
    let tool_line = situation.tool_line.clone();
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
        happiness_points: None,
        own_points: 0.0,
        team: 0.0,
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
    // What a lone-only trait's days alone give up: the other seats.
    let alone_cost = match t {
        Trait::TalksToMachines | Trait::Loner if ctx.seats_filled => Some(f64::INFINITY),
        Trait::TalksToMachines | Trait::Loner => ctx.alone_cost.filter(|&c| c > 0.0),
        _ => None,
    };
    let mut outcomes = Vec::with_capacity(arguments.len());
    let mut reached = 0.0;
    for ArgumentChance { arg, probability } in arguments {
        let (mut total, mut wage_base) = (0.0, 0.0);
        let mut team = 0.0;
        x.arg = arg.clone();
        x.luck = luck(arg.as_deref());
        for day_index in 0..n {
            let day = day_index as f64;
            let (day_start, wage_start) = (total, wage_base);
            // The hours of the day they work, and those hours' share of it.
            let end = day * 24.0 + 24.0;
            let start = (day * 24.0).max(away).min(end);
            let present = (end - start) / 24.0;
            let stretch =
                day_state(t, e, &others, &mut x.situation, day_index, &steps, &mut stretches);
            x.production_base = stretch.production_base;
            if let Some(peers) = stretch.peers {
                x.happiness_recipients = peers.happiness_recipients;
                x.happiness_points = Some(peers.happiness_points);
                peers.patch.apply(&mut x.situation);
                if let Some(female) = peers.patch.female_coworkers {
                    x.male_coworkers = (peers.patch.coworkers - female).max(0.0);
                }
                if let Some((all, own)) = peers.peer_production {
                    team += (all - own) / CFG.output_divisor * (1.0 + bonus) * sell_ratio * 24.0;
                    total += (all - own * (1.0 - present)) / CFG.output_divisor
                        * (1.0 + bonus)
                        * sell_ratio
                        * 24.0;
                    continue;
                }
            }
            x.day = day;
            x.age = e.age + day;
            x.tenure_days = x.situation.tenure_days + day;
            x.employed_days = x.situation.employed_days + day;
            // The held tool's part of the day: none once its hours run out,
            // which wear only while they work.
            let tooled = if let Some(line) = &tool_line {
                let held = line.iter().map(|x| (x.1.min(end) - x.0.max(start)).max(0.0));
                held.sum::<f64>().min(end - start) / 24.0
            } else if !holds_tool {
                0.0
            } else {
                tool_hours.map_or(present, |h| ((h + away - start) / 24.0).clamp(0.0, present))
            };
            for (has_tool, share) in [(true, tooled), (false, present - tooled)] {
                if share <= 0.0 {
                    continue;
                }
                x.situation.has_tool = has_tool;
                x.paid_today = 0.0;
                x.own_points = 0.0;
                x.team = 0.0;
                total += hourly(t, &mut x) * 24.0 * share;
                team += x.team * 24.0 * share;
                wage_base += x.paid_today * 24.0 * share;
            }
            if present < 1.0 {
                x.own_points = 0.0;
                x.team = 0.0;
                hourly(t, &mut x);
                total += x.team * 24.0 * (1.0 - present);
                team += x.team * 24.0 * (1.0 - present);
            }
            // A day alone is worth what the trait gains over the seats kept
            // empty for it; when the seats earn more, they are filled and
            // the trait doesn't work.
            if let Some(cost) = alone_cost
                && x.situation.coworkers == 0.0
            {
                if total - day_start > cost {
                    total -= cost;
                } else {
                    (total, wage_base) = (day_start, wage_start);
                }
            }
        }
        reached += probability * team;
        outcomes.push(ArgumentOutcome { arg, probability, value: total, wage_base });
    }
    let value = outcomes.iter().fold(0.0, |a, o| a + o.probability * o.value);
    let wage_base = outcomes.iter().fold(0.0, |a, o| a + o.probability * o.wage_base);
    if outcomes.len() <= 1 {
        outcomes.clear();
    }
    TraitResult { value: Some(value), outcomes, wage_base, team: reached, note: Note::None }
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
            if !second_wind_fits(e, gain) {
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
            // A boost held was for this hand, as with any card (other_changes).
            if e.training_boost {
                next.training_boost = false;
                set.push(FieldChange { name: "trainingBoost", value: 0.0 });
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
        Kind::SecondWind => second_wind_fits(e, c.gain),
        _ => true,
    }
}

/// Whether a Second Wind of `gain` can be taken: whole trainings, within
/// the potential's cap where the maximum is known.
fn second_wind_fits(e: &RulesEmployee, gain: f64) -> bool {
    gain.is_finite()
        && gain.fract() == 0.0
        && gain > 0.0
        && e.potential_max.is_none_or(|m| m + gain <= CFG.potential_max_cap)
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

/// A gained trait's value, and the coworkers' part of it
/// (`TraitResult::team`).
#[derive(Clone, Copy)]
struct Gained {
    value: Option<f64>,
    team: f64,
}
impl Gained {
    fn of(r: &TraitResult) -> Gained {
        Gained { value: r.value, team: r.team }
    }
}

/// A gained trait's value, kept in the memo.
struct GainedValue {
    trait_id: Trait,
    value: Gained,
}

/// A training's value at one depth, with later trainings counted or not
/// (`Context::future_training`: the later pool is priced without them, in
/// the same memo), kept in the memo.
struct ValueAtDepth {
    depth: f64,
    future: bool,
    value: Worth,
}

/// What an outcome leaves that its later hands are dealt by: the sum of
/// Luck training reads, below the floor too, the employee's own Luck and
/// the traits held. Two outcomes the game shows at the same Luck can still
/// differ in the first two: a later Luck drill wins back what the floor
/// hides, and Retrain out of Luck reads their own.
struct LaterKey {
    sum: f64,
    own: f64,
    codes: Vec<Code>,
}

impl LaterKey {
    /// The key of an outcome that adds `delta` Luck and leaves `traits`.
    fn of(e: &RulesEmployee, delta: f64, traits: &[Held], ctx: &Context) -> LaterKey {
        let shift = traits_luck(traits, ctx) - traits_luck(e.traits(), ctx);
        LaterKey {
            sum: training_luck_sum(e) + delta + shift,
            own: e.luck + delta,
            codes: codes_of(traits),
        }
    }

    fn is(&self, other: &LaterKey) -> bool {
        self.sum == other.sum && self.own == other.own && same_codes(&self.codes, &other.codes)
    }
}

/// The later hands of the employee an outcome leaves (`LaterKey`), kept in
/// the memo (`later_hand_gain`).
struct LaterGain {
    key: LaterKey,
    /// The Luck they are dealt at.
    luck: f64,
    /// The pool they are dealt from (`after_pool`).
    pool: Rc<Pool>,
    /// The trainings left after it, later Second Winds counted but not the
    /// trainings later Crams take away (`valued_trainings`).
    taken: Rc<[Later]>,
    /// Whether any of those, or of the trainings left now, has no room
    /// left for a Second Wind.
    spent: bool,
    /// What a later hand gains, at the rules' values (`LaterGain::value`).
    value: Cell<Option<LaterWorth>>,
    /// The same for the last of them (`LaterGain::last`).
    last: Cell<Option<LaterWorth>>,
}

impl LaterGain {
    /// What a later hand gains: the hand dealt from its pool, at its Luck,
    /// against the hand dealt now (`later_hand`).
    #[cfg(test)]
    fn value(&self, e: &RulesEmployee, ctx: &Context, memo: &Memo) -> LaterWorth {
        self.gains(e, ctx, memo, [true, false])[0]
    }

    /// `value` (`[0]`), and the same for the last later hand (`[1]`), both
    /// hands dealt without Cram or Double down: each where `need` asks.
    fn gains(
        &self,
        e: &RulesEmployee,
        ctx: &Context,
        memo: &Memo,
        need: [bool; 2],
    ) -> [LaterWorth; 2] {
        let cells = [&self.value, &self.last];
        let missing = [0, 1].map(|v| need[v] && cells[v].get().is_none());
        if missing.contains(&true) {
            let now = later_hands_now(e, ctx, memo, missing);
            let got =
                hand_gains(e, &self.pool, self.luck, ctx.management, now, self.spent, missing);
            for v in 0..2 {
                if missing[v] {
                    cells[v].set(Some(got[v]));
                }
            }
        }
        [0, 1].map(|v| cells[v].get().unwrap_or_default())
    }
}

/// The pool a later training deals from after an outcome (`LaterKey`),
/// kept in the memo.
struct LaterPool {
    key: LaterKey,
    pool: Rc<Pool>,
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
    /// What a later hand gains from an outcome's Luck and traits.
    later_gains: RefCell<Vec<Rc<LaterGain>>>,
    /// The pools those later hands are dealt from.
    later_pools: RefCell<Vec<LaterPool>>,
    /// A later hand's value now (`reroll_value` of `later_pool`).
    later_hand: Cell<Option<LaterWorth>>,
    /// The same for the last of them (`last_hand`).
    last_hand: Cell<Option<LaterWorth>>,
    /// A later hand's chances to take a Second Wind now, by its gain
    /// (`later_wind`).
    later_wind: std::cell::OnceCell<Rc<[Winds]>>,
    /// The chance a later hand takes a Cram now (`later_cram`).
    later_cram: Cell<Option<f64>>,
    /// The trainings left now (`later_trainings`).
    later_taken: std::cell::OnceCell<Rc<[Later]>>,
    /// The same without later Crams' lost trainings (`valued_trainings`).
    later_valued: std::cell::OnceCell<Rc<[Later]>>,
    /// What a later training adds on average (`path_step`).
    path_step: Cell<Option<PathStep>>,
    /// The employee once the trainings left are taken (`path_end`).
    path_end: std::cell::OnceCell<Option<Rc<PathEnd>>>,
    /// This memo is a path end's: its cards are valued there, with no path
    /// after it.
    at_path_end: bool,
    /// The memo of the employee once a Cram takes its training (`crammed`).
    crammed: std::cell::OnceCell<Box<Memo>>,
    /// `peer_shift` from the employee to themselves (`own_shift`).
    own_shift: Cell<Option<f64>>,
}

/// The employee once a Cram takes the training it costs: the potential left
/// and its maximum lower by it, and that employee's memo. The other changes
/// a Cram makes (its stat, a boost held) are the card's own.
pub fn crammed<'m>(e: &RulesEmployee, memo: &'m Memo) -> (RulesEmployee, &'m Memo) {
    let cost = CFG.cards.cram_potential_cost;
    let after = RulesEmployee {
        potential_left: (e.potential_left - cost).max(0.0),
        potential_max: e.potential_max.map(|m| m - cost),
        ..e.clone()
    };
    let memo = memo
        .crammed
        .get_or_init(|| Box::new(Memo { at_path_end: memo.at_path_end, ..Memo::default() }));
    (after, memo)
}

/// Whether a Cram leaves no training: the one it takes is then the last
/// hand, priced for the employee it leaves (`cram_cost`).
pub fn cram_leaves_none(e: &RulesEmployee) -> bool {
    e.potential_left - CFG.cards.cram_potential_cost < 1.0
}

/// Gained traits' values kept across employees who differ only in their
/// potential: a trait's value never reads it, so the training outlooks of
/// one employee at several potentials can share them (`sharing_traits`).
/// By a hash of the trait, the employee and the context; a value is taken
/// only for the same trait, employee (but for the potential) and context.
#[derive(Default)]
pub struct SharedTraits(RefCell<FastMap<u64, Vec<SharedTrait>>>);
struct SharedTrait {
    trait_id: Trait,
    employee: RulesEmployee,
    context: Context,
    value: Gained,
}

thread_local! {
    static SHARED_TRAITS: RefCell<Option<Rc<SharedTraits>>> = const { RefCell::new(None) };
    static BARE_SITUATION: Rc<Situation> = Rc::new(Situation::default());
}

/// Runs `f` with gained traits' values kept in `shared`, then as before.
pub fn sharing_traits<T>(shared: &Rc<SharedTraits>, f: impl FnOnce() -> T) -> T {
    let before = SHARED_TRAITS.with(|s| s.replace(Some(shared.clone())));
    let out = f();
    SHARED_TRAITS.with(|s| s.replace(before));
    out
}

/// The employee as a trait's value reads them: the potential left out.
fn without_potential(e: &RulesEmployee) -> RulesEmployee {
    RulesEmployee { potential_left: 0.0, potential_max: None, ..e.clone() }
}

/// Whether two contexts are the same, the situation compared by its handle
/// first.
fn same_context(a: &Context, b: &Context) -> bool {
    if Rc::ptr_eq(&a.situation, &b.situation) {
        let bare = BARE_SITUATION.with(Rc::clone);
        Context { situation: bare.clone(), ..a.clone() } == Context { situation: bare, ..b.clone() }
    } else {
        a == b
    }
}

/// `trait_value` of gained trait `t`, from the shared values when kept.
fn shared_trait_value(t: Trait, code: &Code, e: &RulesEmployee, ctx: &Context) -> Gained {
    let value = || Gained::of(&trait_value(code, e, ctx, None, /* held */ false));
    let Some(shared) = SHARED_TRAITS.with(|s| s.borrow().clone()) else { return value() };
    let employee = without_potential(e);
    let mut h = FastHasher::default();
    h.write_u8(t as u8);
    for x in [employee.age, employee.production, employee.luck, employee.responsibility] {
        h.write_u64(x.to_bits());
    }
    h.write_u64(ctx.sell_ratio.to_bits());
    let key = h.finish();
    if let Some(kept) = shared.0.borrow().get(&key).and_then(|list| {
        list.iter()
            .find(|x| x.trait_id == t && x.employee == employee && same_context(&x.context, ctx))
    }) {
        return kept.value;
    }
    let value = value();
    shared.0.borrow_mut().entry(key).or_default().push(SharedTrait {
        trait_id: t,
        employee,
        context: ctx.clone(),
        value,
    });
    value
}

fn gained_trait(code: &Code, e: &RulesEmployee, ctx: &Context, memo: Option<&Memo>) -> Option<f64> {
    gained(code, e, ctx, memo).value
}
fn gained(code: &Code, e: &RulesEmployee, ctx: &Context, memo: Option<&Memo>) -> Gained {
    let t = code.known();
    if let (Some(m), Some(t)) = (memo, t)
        && let Some(value) =
            m.gained_traits.borrow().iter().find(|x| x.trait_id == t).map(|x| x.value)
    {
        return value;
    }
    let value = match t {
        Some(t) => shared_trait_value(t, code, e, ctx),
        None => Gained::of(&trait_value(code, e, ctx, None, /* held */ false)),
    };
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
            if !second_wind_fits(e, c.gain) {
                return None;
            }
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
    let base = stat_or_trait_value(e, c, ctx, memo)?;
    let shift = card_shift(e, c, ctx, Some(memo));
    let mut value = base + later_cards_value(e, c, ctx, memo);
    if let Some(shift) = shift {
        value += shift;
    }
    // Later trainings change the stats the card works on: for the share of
    // the working days they are taken, it is valued at the path's end.
    if let Some(end) = path_end(e, ctx, memo) {
        let outs = end.stops.as_ref().map(|_| card_outcomes(e, c, ctx)).unwrap_or_default();
        let paths = end.stops.as_ref().map(|s| outcome_paths(e, ctx, &end.step, s, &outs));
        if let Some(later) = at_path_end(e, &end, c, ctx, &outs, paths.as_deref()) {
            value += end.weight * (later - (base + shift.unwrap_or(0.0)));
            // The comparisons day by day over the chances of the points
            // risen, where the path counts them at its average
            // (`outcome_spreads`).
            if let (Some(stops), Some(paths)) = (&end.stops, &paths) {
                let (step, count) = (&end.step, end.count);
                let spreads = outcome_spreads(e, ctx, c, step, count, stops, &outs, paths);
                value += outs.iter().zip(spreads).fold(0.0, |a, (o, s)| a + o.probability * s);
            }
        }
        if lowers_expectation(c.kind)
            && let Some(now) = card_outcomes(e, c, ctx).first()
        {
            let (before, after) = (negotiation_room(e), negotiation_room(&now.next));
            value += blocked_value(e, &end.step, end.count, before, after);
        }
    }
    Some(value)
}

/// What a card adds at the path's end, the standing traits' shift included.
/// A Negotiation or Long contract taken now starts the path from the lowered
/// expectation (`lowered_end`): there it adds the base expectation that path
/// ends lower by, valued as `hourly_gain` values a drop, and what the
/// trainings it freed past the floor earn: their Production, and the bonus
/// their Responsibility gives all of it. What their cards are worth beyond
/// those stats is counted apart (`blocked_value`).
/// `outs` are the card's outcomes and `paths` where each meets the
/// coworkers (`outcome_paths`), where the path stops short of a comparison.
fn at_path_end(
    e: &RulesEmployee,
    end: &PathEnd,
    c: &Card,
    ctx: &Context,
    outs: &[Outcome],
    paths: Option<&[OutcomePath]>,
) -> Option<f64> {
    // `peer_shift` counts the coworkers' traits from the roster as it is,
    // which the path's end isn't: a change from the end is the difference
    // of two shifts from `e`.
    let shift = |next: &RulesEmployee| peer_shift(e, next, ctx) - end.shift;
    let end_e = &end.employee;
    // Where an outcome's own path stops elsewhere than the employee's (a
    // Production card, or a trait that adds to the Production compared,
    // such as Specialist), it takes the later trainings as far as its own
    // stop, as the price's path does (`outcome_stops`).
    let stops = end.stops.as_ref();
    let each = stops.zip(paths).and_then(|(s, paths)| outcome_stops(s, paths));
    if let (Some(stops), Some(each)) = (stops, each)
        && each.iter().any(|s| *s != stops.stop)
        && !lowers_expectation(c.kind)
    {
        let (hours, from) = (hours_left(end_e), hourly_profit(end_e, ctx));
        // What the trainings held short of an outcome's stop give up, and
        // the comparisons at its path's end.
        let held = |o: &Outcome, s: Option<PathStop>| {
            let held = path_employee_stopped(e, &end.step, end.count, s);
            let to = path_outcome(o, &end.step, end.count, s).next;
            (hourly_profit(&held, ctx) - from) * hours + shift(&to)
        };
        // A card the path counts: each outcome from its own stats.
        if on_the_path(c) {
            return Some(outs.iter().zip(each).fold(0.0, |a, (o, s)| {
                let to = path_outcome(o, &end.step, end.count, s).next;
                a + o.probability * ((hourly_profit(&to, ctx) - from) * hours + shift(&to))
            }));
        }
        // Any other card: its value on the employee at the path's end, and
        // each outcome's own path.
        let later = stat_or_trait_value(end_e, c, ctx, &end.memo)?;
        return Some(
            later + outs.iter().zip(each).fold(0.0, |a, (o, s)| a + o.probability * held(o, s)),
        );
    }
    if lowers_expectation(c.kind) {
        let now = card_outcomes(e, c, ctx).into_iter().next()?;
        let stop = end.stops.as_ref().and_then(|s| s.stop);
        let with = path_outcome(&now, &end.step, end.count, stop).next;
        let drop = negotiation_base(end_e) - negotiation_base(&with);
        let lower = paid_points_per_hour(&with) * drop * wage_trait_multiplier(end_e);
        let earned = |x: &RulesEmployee| points_per_hour(x) * (1.0 + career_bonus(x, 1.0));
        let freed = (earned(&with) - earned(end_e)) * ctx.sell_ratio
            - (paid_points_per_hour(&with) - paid_points_per_hour(end_e)) * end_e.wage_expectation;
        return Some((lower + freed) * hours_left(end_e) + shift(&with));
    }
    let later = stat_or_trait_value(end_e, c, ctx, &end.memo)?;
    let shifts = changed_outcomes(end_e, c);
    Some(later + shifts.iter().fold(0.0, |a, (p, next)| a + p * shift(next)))
}

/// What a stat, wage or trait card adds over the working life at the
/// employee's stats now, the standing traits left out.
fn stat_or_trait_value(e: &RulesEmployee, c: &Card, ctx: &Context, memo: &Memo) -> Option<f64> {
    match trait_card_value(e, c, ctx, Some(memo)) {
        None => hourly_gain(e, c, ctx).map(|h| h * hours_left(e)),
        Some(v) => v,
    }
}

const PEER_TRAITS: [Trait; 4] = [Trait::Rival, Trait::Mentor, Trait::PrimaDonna, Trait::Envious];
fn is_peer_trait(code: &Code) -> bool {
    code.known().is_some_and(|t| PEER_TRAITS.contains(&t))
}
/// An unpriced value (None) counts as 0 in a sum.
fn null_as_zero(value: Option<f64>) -> f64 {
    value.unwrap_or(0.0)
}

/// Each outcome of a card that changes Production, the wage or the traits,
/// with its chance: a rolled argument (Diamond in the Rough's stat) moves
/// Production on its own roll only. None for a Wild Card.
fn changed_outcomes(e: &RulesEmployee, c: &Card) -> Vec<(f64, RulesEmployee)> {
    if c.kind == Kind::WildCard {
        return Vec::new();
    }
    let changes = |outcome: &Outcome| {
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
        outcome.next.production != e.production
            || outcome.next.wage_expectation != e.wage_expectation
            || !same_traits
    };
    card_outcomes(e, c, &default_context())
        .into_iter()
        .filter(changes)
        .map(|o| (o.probability, o.next))
        .collect()
}

/// `peer_shift` over a card's outcomes, each at its chance, from `e` as
/// they are (`own_shift`); None where no outcome changes Production, the
/// wage or the traits.
fn card_shift(e: &RulesEmployee, c: &Card, ctx: &Context, memo: Option<&Memo>) -> Option<f64> {
    let outs = changed_outcomes(e, c);
    if outs.is_empty() {
        return None;
    }
    let own = own_shift(e, ctx, memo);
    Some(outs.iter().fold(0.0, |a, (p, next)| a + p * (peer_shift(e, next, ctx) - own)))
}

/// `peer_shift` from `e` to themselves. It counts the standing traits from
/// the roster as it is, which `e` may not be (a later hand's employee after
/// a card, a career's later day): the comparisons `e` already changes are
/// none of a card's. Near 0 for the roster's own employee: their
/// coworkers' peer of them is built apart, in a situation of its own.
fn own_shift(e: &RulesEmployee, ctx: &Context, memo: Option<&Memo>) -> f64 {
    let work = || peer_shift(e, e, ctx);
    let Some(memo) = memo else {
        return work();
    };
    if let Some(v) = memo.own_shift.get() {
        return v;
    }
    let v = work();
    memo.own_shift.set(Some(v));
    v
}

/// What going from `e` to `after` does to the standing traits,
/// the employee's own and each coworker's.
fn peer_shift(e: &RulesEmployee, after: &RulesEmployee, ctx: &Context) -> f64 {
    shift_of(e, after, ctx, is_peer_trait)
}

/// `peer_shift` of the traits that compare Production (Rival, Mentor).
fn production_shift(e: &RulesEmployee, after: &RulesEmployee, ctx: &Context) -> f64 {
    shift_of(e, after, ctx, |c| matches!(c.known(), Some(Trait::Rival | Trait::Mentor)))
}

/// `peer_shift` of the standing traits `counted` picks.
fn shift_of(
    e: &RulesEmployee,
    after: &RulesEmployee,
    ctx: &Context,
    counted: fn(&Code) -> bool,
) -> f64 {
    let mut total = 0.0;
    for t in after.traits().iter().filter(|t| counted(&t.code)) {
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
        female: None,
    };
    for coworker in models.iter() {
        let theirs: Vec<(usize, &Held)> = coworker
            .employee
            .traits()
            .iter()
            .enumerate()
            .filter(|(_, t)| counted(&t.code))
            .collect();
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
        for (i, t) in theirs {
            let with = |ctx: &Context| {
                null_as_zero(
                    trait_value(
                        &t.code,
                        &coworker.employee,
                        ctx,
                        t.arg.clone(),
                        /* held */ true,
                    )
                    .value,
                )
            };
            total += with(&moved) - held_value(coworker, i, || with(&coworker.context));
        }
    }
    total
}

/// Coworker trait `i`'s value in the coworker's own context (`work`), kept
/// with the coworker once worked out.
fn held_value(coworker: &Coworker, i: usize, work: impl FnOnce() -> f64) -> f64 {
    if let Some(Some(v)) = coworker.held_values.0.borrow().get(i) {
        return *v;
    }
    let v = work();
    let mut kept = coworker.held_values.0.borrow_mut();
    if kept.len() <= i {
        kept.resize(i + 1, None);
    }
    kept[i] = Some(v);
    v
}

/// `secondWindValue`: each extra training is priced like any training, made
/// that many days later, net of what its energy earns elsewhere. They come
/// after the trainings left and the later Second Winds those deal, and
/// deal their own (`later_wind`); the room it takes under the cap is room a
/// later one can't take, so a hand that would have gone on one takes a
/// card instead (`trainings_taken` with it against without it). With a
/// `price` callback, the training is priced by it (and not kept in the
/// memo). Nothing where it can't be taken (`second_wind_fits`).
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
    second_wind_after(e, gain, ctx, depth, price, memo, 0.0)
}

/// `second_wind_quoted` for a Second Wind taken at the hand `after`
/// trainings from now deal: those trainings are gone by then, and the ones
/// after them are counted from it (their later Second Winds too), each
/// discounted from now.
fn second_wind_after(
    e: &RulesEmployee,
    gain: f64,
    ctx: &Context,
    depth: f64,
    price: &Quote,
    memo: &Memo,
    after: f64,
) -> Result<f64, Stopped> {
    if depth <= 0.0 || !second_wind_fits(e, gain) {
        return Ok(0.0);
    }
    let days = working_days(e);
    if days == 0.0 {
        return Ok(0.0);
    }
    let winds = later_wind(e, ctx, memo);
    let winds = &winds[(after as usize).min(winds.len())..];
    let (room, most) = (wind_room(e), most_trainings(e) - after);
    let left = (e.potential_left - after).max(0.0);
    // Later Crams' lost trainings aren't taken from the count: a later
    // hand's value already pays for the one its Cram would take away.
    let without = trainings_taken(left, room, most, winds);
    let with = trainings_taken(left + gain, room - gain, most, winds);
    // Its trainings, and those whose room it takes, are valued at a hand
    // that still deals Second Winds, though the cap may leave them none
    // (`Later::spent`): the later Second Winds counted here are too few to
    // tell how much of the room the hands left would have taken. Each is
    // priced from the day it comes where the price can tell; otherwise
    // it is today's hand, discounted to the hours of work left then.
    let hands = later_hands_from(e, ctx, price, depth, memo, (&without, &with), (after, gain))?;
    Ok(added_trainings(
        &without,
        &with,
        |k| {
            let hand = hands[k as usize - 1];
            LaterValue { hand, spent: hand }
        },
        |k| energy_on(&ctx.energy, (k + after) / e.trainings_per_day),
    ))
}

/// The hand of each training `with` and `without` differ in, from the
/// first (`added_trainings`), at `depth`: training k after the `after`
/// already gone comes (k + after) / rate days on.
/// Priced from that day where the price can tell (`Quote::dealt_on`);
/// otherwise a later hand now, discounted to the hours of work left then.
/// A hand priced from its day is dealt as the trainings after it allow: with
/// the chance another follows it (`with`), from an employee with a training
/// left, so it can hold Double down and Cram, though the employee has none
/// left now; otherwise from one with none left, which can't.
/// One of the Second Wind's own trainings (its `gain` after the trainings
/// left) comes after those it added before it: the price counts them on
/// the path the hand is dealt after (`Dealt::added`). The later Second
/// Winds' trainings after them are priced as the path leaves them.
fn later_hands_from(
    e: &RulesEmployee,
    ctx: &Context,
    price: &Quote,
    depth: f64,
    memo: &Memo,
    (without, with): (&[Later], &[Later]),
    (after, gain): (f64, f64),
) -> Result<Vec<f64>, Stopped> {
    let own = (e.potential_left - after).max(0.0) + gain;
    let mut now = None;
    let mut hands = Vec::with_capacity(without.len().max(with.len()));
    let mut added = vec![0.0; after.max(0.0) as usize];
    for k in 0..without.len().max(with.len()) {
        let (a, b) =
            (without.get(k).copied().unwrap_or_default(), with.get(k).copied().unwrap_or_default());
        let before = added.len();
        added.push(b.hand() - a.hand());
        if a == b {
            hands.push(0.0);
            continue;
        }
        let at = ((k + 1) as f64 + after) / e.trainings_per_day;
        let added = if (k + 1) as f64 <= own { &added[..before] } else { &[] };
        let hand = match price.dealt_after(at, added) {
            Some(then) => {
                let follow = 1.0 - last_share(with, k);
                let mut hand = 0.0;
                if follow > 0.0 {
                    let next =
                        RulesEmployee { potential_left: e.potential_left.max(1.0), ..e.clone() };
                    hand += follow * later_training(&next, ctx, &then, depth, memo, false)?.value;
                }
                if follow < 1.0 {
                    let last = RulesEmployee { potential_left: 0.0, ..e.clone() };
                    hand += (1.0 - follow)
                        * later_training(&last, ctx, &then, depth, memo, false)?.value;
                }
                hand
            }
            None => {
                let hand = match now {
                    Some(hand) => hand,
                    None => *now.insert(later_training(e, ctx, price, depth, memo, false)?),
                };
                hand.on(e, at)
            }
        };
        hands.push(hand);
    }
    Ok(hands)
}

/// A later hand's value, and its value where the cap leaves no Second Wind
/// in the pool (`Later::spent`).
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct LaterValue {
    pub hand: f64,
    pub spent: f64,
}

/// The same were the hand taken now, before the days it comes later take
/// their part (`Worth`).
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct LaterWorth {
    pub hand: Worth,
    pub spent: Worth,
}

impl LaterWorth {
    fn scaled(self, by: f64) -> LaterWorth {
        LaterWorth { hand: self.hand.scaled(by), spent: self.spent.scaled(by) }
    }
    fn plus(self, other: LaterWorth) -> LaterWorth {
        LaterWorth { hand: self.hand.plus(other.hand), spent: self.spent.plus(other.spent) }
    }
    fn minus(self, other: LaterWorth) -> LaterWorth {
        self.plus(other.scaled(-1.0))
    }
    /// Both `at` days from now (`Worth::on`).
    fn on(self, e: &RulesEmployee, at: f64) -> LaterValue {
        LaterValue { hand: self.hand.on(e, at), spent: self.spent.on(e, at) }
    }
}

/// What the trainings `with` holds over `without` add (less where it holds
/// fewer), training k (from 1) a hand worth `hand(k)` where it takes a card
/// other than a Second Wind, for its energy `energy(k)` where it is taken.
/// A training whose hand isn't worth its energy counts as not taken.
fn added_trainings(
    without: &[Later],
    with: &[Later],
    hand: impl Fn(f64) -> LaterValue,
    energy: impl Fn(f64) -> f64,
) -> f64 {
    let mut total = 0.0;
    for k in 0..without.len().max(with.len()) {
        let (a, b) =
            (without.get(k).copied().unwrap_or_default(), with.get(k).copied().unwrap_or_default());
        let (open, spent, taken) = (b.open() - a.open(), b.spent - a.spent, b.taken - a.taken);
        if open == 0.0 && spent == 0.0 && taken == 0.0 {
            continue;
        }
        let at = (k + 1) as f64;
        let (value, cost) = (hand(at), energy(at));
        // A Second Wind's training is taken only where the room holds one.
        if value.hand > cost {
            total += open * value.hand - (taken - spent) * cost;
        }
        if value.spent > cost {
            total += spent * (value.spent - cost);
        }
    }
    total
}

/// A later training: the chance it is taken, and the chance its hand's
/// best card is then a Second Wind, which adds trainings, not a card. Of
/// the chance it is taken, `spent` is the chance the room under the cap
/// is then too small for any Second Wind: its hand is dealt from the pool
/// without them, where a rarity they leave short of a hand deals none.
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct Later {
    pub taken: f64,
    pub wind: f64,
    pub spent: f64,
}

impl Later {
    /// The chance it takes a card other than a Second Wind.
    pub fn hand(&self) -> f64 {
        self.taken - self.wind
    }
    /// The chance it takes a card from a pool that still deals Second Winds.
    fn open(&self) -> f64 {
        self.hand() - self.spent
    }
}

/// The least potential a Second Wind adds: with less room under the cap,
/// no hand deals one.
fn least_wind() -> f64 {
    Rarity::ALL
        .iter()
        .flat_map(|&r| numeric_cards(r))
        .map(Card::from)
        .filter(|c| c.kind == Kind::SecondWind)
        .fold(f64::INFINITY, |least, c| least.min(c.gain))
}

/// The potential Second Winds can still add: up to the cap on the
/// potential. Nothing when the potential's maximum isn't known (the careers
/// take no Second Wind then).
fn wind_room(e: &RulesEmployee) -> f64 {
    e.potential_max.map_or(0.0, |m| (CFG.potential_max_cap - m).max(0.0))
}

/// The most trainings the working days hold, one every 1 / rate days.
fn most_trainings(e: &RulesEmployee) -> f64 {
    (working_days(e) * rate_of(e)).floor()
}

/// A later hand's chances to take a Second Wind, by gain: (gain, chance).
pub type Winds = Vec<(f64, f64)>;

/// The trainings `left` potential (whole trainings) and `room` under the
/// cap give, from the first: training k's best card is a Second Wind of
/// gain g with chance p (`winds[k]`, none past the list), taken only where
/// the room holds it and the working days (`most` trainings) the first
/// training it adds, after the ones already queued; one that doesn't fit
/// leaves the hand's other cards. Without one to take, every
/// training left is taken. A training is `spent` where the room left is
/// less than any Second Wind adds.
pub fn trainings_taken(left: f64, room: f64, most: f64, winds: &[Winds]) -> Vec<Later> {
    trainings_dealt(left, room, most, winds, 0.0)
}

/// `trainings_taken` where a hand that takes no Second Wind takes a Cram
/// with chance `cram`, where a training is left after it to take: that
/// training is lost, and the potential's maximum falls with it, so the room
/// under the cap grows by 1. The hand itself takes a card.
pub fn trainings_dealt(left: f64, room: f64, most: f64, winds: &[Winds], cram: f64) -> Vec<Later> {
    let least = least_wind();
    let left = left.max(0.0).floor() as usize;
    let spent = |r: usize| if (r as f64) < least { 1.0 } else { 0.0 };
    let room = room.max(0.0).floor() as usize;
    if cram <= 0.0 && (winds.iter().all(Vec::is_empty) || room == 0) {
        return vec![Later { taken: 1.0, wind: 0.0, spent: spent(room) }; left];
    }
    // The chance of each (potential left, room) after each training: the
    // two add up to at most left + room, and fall by 1 a training (a Cram
    // moves one from the potential to the room).
    let width = left + room + 1;
    let at = |l: usize, r: usize| l * width + r;
    let mut now = vec![0.0; width * width];
    let mut next = now.clone();
    now[at(left, room)] = 1.0;
    let mut trainings = Vec::new();
    loop {
        let n = trainings.len();
        let winds: &[(f64, f64)] = winds.get(n).map_or(&[], |w| w);
        next.iter_mut().for_each(|x| *x = 0.0);
        let mut later = Later::default();
        for l in 1..=left + room {
            for r in 0..=left + room - l {
                let m = now[at(l, r)];
                if m == 0.0 {
                    continue;
                }
                later.taken += m;
                later.spent += m * spent(r);
                let mut rest = m;
                // This training is n + 1, the l - 1 left after it come
                // next: a Second Wind's first training would be n + l + 1.
                let fits = (n + l + 1) as f64 <= most;
                for &(gain, p) in winds.iter().filter(|_| fits) {
                    let g = gain as usize;
                    if g <= r {
                        next[at(l - 1 + g, r - g)] += m * p;
                        later.wind += m * p;
                        rest -= m * p;
                    }
                }
                if cram > 0.0 && l >= 2 {
                    next[at(l - 2, r + 1)] += rest * cram;
                    rest *= 1.0 - cram;
                }
                next[at(l - 1, r)] += rest;
            }
        }
        if later.taken == 0.0 {
            break;
        }
        trainings.push(later);
        std::mem::swap(&mut now, &mut next);
    }
    trainings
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
) -> Result<Worth, Stopped> {
    let kept = if boosted { &memo.boosted } else { &memo.second_wind };
    if !price.is_given()
        && let Some(v) = kept
            .borrow()
            .iter()
            .find(|x| x.depth == depth && x.future == ctx.future_training)
            .map(|x| x.value)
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
    let v = outlook_quoted(e, ctx, price, depth - 1.0, memo)?.worth();
    if !price.is_given() {
        kept.borrow_mut().push(ValueAtDepth { depth, future: ctx.future_training, value: v });
    }
    Ok(v)
}

/// The pool a later hand is dealt from once the cap leaves no room for a
/// Second Wind: without them. The pool as it is when the potential's
/// maximum isn't known (no cap is counted then).
fn without_winds<'a>(e: &RulesEmployee, pool: &'a Pool) -> Cow<'a, Pool> {
    let wind = |c: &PoolCard| c.card.kind == Kind::SecondWind;
    if e.potential_max.is_none() || !pool.0.iter().flatten().any(wind) {
        return Cow::Borrowed(pool);
    }
    let mut pool = pool.clone();
    for cards in pool.0.iter_mut() {
        cards.retain(|c| !wind(c));
    }
    Cow::Owned(pool)
}

/// A later hand dealt from `pool` at Luck `luck`, as dealt (`[0]`) and as
/// the last hand (`[1]`, `reroll_values`), each where `need` asks; with
/// `spent`, also where the cap leaves no Second Wind in it (`without_winds`),
/// otherwise that is the hand as dealt.
fn dealt_hands(
    e: &RulesEmployee,
    pool: &Pool,
    luck: f64,
    management: f64,
    spent: bool,
    need: [bool; 2],
) -> [LaterWorth; 2] {
    let hand = reroll_values(pool, luck, management, false, need);
    let without = match spent.then(|| without_winds(e, pool)) {
        Some(Cow::Owned(pool)) => reroll_values(&pool, luck, management, false, need),
        _ => hand,
    };
    [0, 1].map(|v| LaterWorth { hand: hand[v], spent: without[v] })
}

/// `cramCost`: the training Cram takes away, the last one left, less what
/// its energy earns elsewhere. Each hand before it has one training fewer
/// after it once that one is gone, so it costs about a hand with as many
/// after it as the Cram leaves. Where it leaves none (`cram_leaves_none`),
/// that is the last hand, dealt to the employee the Cram leaves
/// (`crammed`): no Cram or Double down in it, its cards valued with nothing
/// after them. Where it leaves some, a later hand as dealt now stands for
/// it: the two differ by what one more training after a hand adds to it,
/// which shrinks as more are left. Priced from the day of the last training
/// where the price can tell (`Quote::dealt_on`); otherwise discounted to
/// the hours of work left then. Valued at `depth`; at depth 0 its cards are
/// valued with no trainings after them.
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
    let left;
    let (dealt, dealt_memo) = if cram_leaves_none(e) {
        left = crammed(e, memo);
        (&left.0, left.1)
    } else {
        (e, memo)
    };
    let until = e.potential_left / e.trainings_per_day;
    let hand = match price.dealt_on(until) {
        Some(then) => later_training(dealt, ctx, &then, depth, dealt_memo, false)?.value,
        None => later_training(dealt, ctx, price, depth, dealt_memo, false)?.on(e, until),
    };
    Ok((hand - energy_on(&ctx.energy, until)).max(0.0))
}

/// The room a Cram leaves under the cap: the potential's maximum falls with
/// the training it takes, so the later hands of the employee it leaves
/// (`crammed`) can deal Second Winds the cap ruled out. What that adds is
/// what a Second Wind's room adds the other way round (`second_wind_after`):
/// the trainings with that room against without it (`added_trainings`).
/// A hand the room opens is also dealt from a pool that holds Second Winds
/// again: without the room it is dealt without them (`Later::spent`), and a
/// Rare row the cap left short of a hand deals none. Both are the rules'
/// own later hand of the employee the Cram leaves, as dealt and without
/// Second Winds (`later_hands_now`), the last hand's where no training
/// follows it (`last_share`), discounted to the hours of work left on the
/// hand's day. Nothing where the Cram leaves no training, or the room it
/// leaves still holds no Second Wind. The same for every stat's Cram, and
/// cheap once the employee it leaves has their later hands priced.
pub fn cram_room(e: &RulesEmployee, ctx: &Context, depth: f64, memo: &Memo) -> f64 {
    if depth <= 0.0 || e.potential_max.is_none() || cram_leaves_none(e) {
        return 0.0;
    }
    let (after, after_memo) = crammed(e, memo);
    let room = wind_room(&after);
    if room < least_wind() || working_days(&after) == 0.0 {
        return 0.0;
    }
    let winds = later_wind(&after, ctx, after_memo);
    let (left, most) = (after.potential_left, most_trainings(&after));
    let opened = CFG.cards.cram_potential_cost;
    let without = trainings_taken(left, room - opened, most, &winds);
    let with = trainings_taken(left, room, most, &winds);
    let [hand, last] = later_hands_now(&after, ctx, after_memo, [true, true]);
    added_trainings(
        &without,
        &with,
        |k| {
            let follow = 1.0 - last_share(&with, k as usize - 1);
            let at = k / after.trainings_per_day;
            hand.scaled(follow).plus(last.scaled(1.0 - follow)).on(&after, at)
        },
        |k| energy_on(&ctx.energy, k / after.trainings_per_day),
    )
}

/// `doubleDownValue`: the next hand dealt without commons, against an
/// ordinary one, discounted to the hours of work left when it comes.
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
    // A boosted hand deals a Second Wind more often than an ordinary one.
    // Priced with given quotes (Double down's own price), both hands value
    // it at its quote, its trainings priced as its own are. The rules' own
    // price, in a later hand's pool, keeps it at nothing, as the later
    // hands keep theirs: their Second Winds are counted apart
    // (`trainings_taken`). Both hands' cards are valued as if taken now and
    // discounted to when the hand comes (`scale`); a Second Wind taken there
    // is priced once the hand's own training is gone, from now, so it is
    // put on the same footing.
    let until = 1.0 / e.trainings_per_day;
    let scale = share_left(e, until);
    if scale == 0.0 {
        return Ok(0.0);
    }
    let wind = |c: &Card| -> Result<Option<f64>, Stopped> {
        match c.kind {
            Kind::SecondWind => next_hand_wind(e, c.gain, ctx, depth, price, memo).map(Some),
            _ => price.quote(c),
        }
    };
    let given = Quote::Given(&wind);
    let hands = if price.is_given() { &given } else { price };
    let boosted = later_training(e, ctx, hands, depth, memo, true)?;
    let ordinary = later_training(e, ctx, hands, depth, memo, false)?;
    Ok(boosted.minus(ordinary).on(e, until))
}

/// A Second Wind in the next hand, as Double down's hands value their
/// cards: its trainings after the ones left once that hand's own is gone
/// (`second_wind_after`), over the hand's discount.
fn next_hand_wind(
    e: &RulesEmployee,
    gain: f64,
    ctx: &Context,
    depth: f64,
    price: &Quote,
    memo: &Memo,
) -> Result<f64, Stopped> {
    let scale = share_left(e, 1.0 / e.trainings_per_day);
    if scale <= 0.0 {
        return Ok(0.0);
    }
    Ok(second_wind_after(e, gain, ctx, depth, price, memo, 1.0)? / scale)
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
    let drill_at = |e: &RulesEmployee, memo: &Memo, stat: Option<Stat>, delta: f64| {
        stat.map_or(0.0, |s| null_as_zero(card_value(e, &Card::drill(s, delta), ctx, depth, memo)))
    };
    let drill = |stat: Option<Stat>, delta: f64| drill_at(e, memo, stat, delta);
    Some(match c.kind {
        // Its stat on the employee it leaves, without the training it takes:
        // no later hand gains from it, nor counts on the path. Its lower
        // maximum leaves later Second Winds room under the cap.
        Kind::Cram => {
            let (after, after_memo) = crammed(e, memo);
            drill_at(&after, after_memo, c.stat, c.delta)
                - model_only(cram_cost(e, ctx, depth, &Price::Model, memo))
                + cram_room(e, ctx, depth, memo)
        }
        Kind::DoubleDown => model_only(double_down_value(e, ctx, depth, &Price::Model, memo)),
        Kind::LongShot => long_shot_chance(e) * drill(c.stat, c.delta),
        // The days it adds come after the trainings left.
        Kind::HealthKick => {
            let end = path_end(e, ctx, memo);
            let profit = hourly_profit(end.as_ref().map_or(e, |end| &end.employee), ctx);
            // Someone away past their last day misses some of these too.
            let missed = (e.away_hours - working_days(e) * 24.0).clamp(0.0, 24.0 * c.delta);
            profit * 24.0 * c.delta - profit * missed
        }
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

/// `futureLuckValue`: extra Luck deals the remaining hands rarer, their
/// Long shots hit more often, and it can open Retrains out of Luck
/// (`later_hands_value` with no trait changed).
pub fn future_luck_value(e: &RulesEmployee, delta: f64, ctx: &Context, memo: &Memo) -> f64 {
    later_hands_value(e, delta, None, ctx, memo, None)
}

/// What a card does to the hands the trainings left deal, over its
/// outcomes (`later_hands_value`).
fn later_cards_value(e: &RulesEmployee, c: &Card, ctx: &Context, memo: &Memo) -> f64 {
    if !ctx.future_training || e.potential_left <= 0.0 {
        return 0.0;
    }
    let mut total = 0.0;
    for o in card_outcomes(e, c, ctx) {
        let delta = o.next.luck - e.luck;
        total += o.probability * later_hands_value(e, delta, later_traits(c, &o), ctx, memo, None);
    }
    total
}

/// The traits an outcome leaves, as the later hands count them: a habit
/// gained or one taken away, and Wild Card's trait when it is a good one.
/// A bad trait (Cut corners', Wild Card's) is left out: it only rules out a
/// habit or two and adds its own Rehab, and pricing that for every bad
/// trait of every pool would cost more than all the rest. The Train tab's
/// cards count it (`dealt_traits`).
pub fn later_traits<'a>(c: &Card, o: &'a Outcome) -> Option<&'a [Held]> {
    let good = || {
        o.traits.iter().flatten().all(|t| match t {
            OutcomeTrait::New { trait_id, .. } => trait_id.rule().polarity == Polarity::Positive,
            OutcomeTrait::Held(_) => true,
        })
    };
    match c.kind {
        Kind::Habit | Kind::HabitPair | Kind::Rehab | Kind::RehabAll => o.next.traits.as_deref(),
        Kind::WildCard if good() => o.next.traits.as_deref(),
        _ => None,
    }
}

/// The traits an outcome leaves, as the Train tab's cards count them in the
/// later hands: `later_traits`, and the bad trait a Cut corners or a Wild
/// Card gives too. The hands after it rule out the habits it conflicts
/// with and can deal its Rehab (`with_bad_traits`).
pub fn dealt_traits<'a>(c: &Card, o: &'a Outcome) -> Option<&'a [Held]> {
    match c.kind {
        Kind::CutCorners | Kind::WildCard => o.next.traits.as_deref(),
        _ => later_traits(c, o),
    }
}

/// Whether two sets of traits hold the same codes.
fn same_codes(a: &[Code], b: &[Code]) -> bool {
    a.len() == b.len() && a.iter().all(|x| b.contains(x))
}

/// `laterHandsValue`: what an outcome that adds `delta` Luck and leaves
/// `traits` (None: the traits held) does to the hands the trainings left
/// deal. They are dealt from the pool of the employee it leaves, at the
/// Luck it leaves: its Luck deals them rarer, makes their Long shots hit
/// more often and opens Retrains out of Luck; its traits rule other habits
/// out (Lucky Charm and Trainer rule out Loner) and change what later cards
/// are worth (a Salvager's Luck drills find toolboxes where the storage is
/// full). The later hands are the trainings left and the later Second Winds
/// they deal, less the trainings that take one (`later_trainings`): a
/// rarer hand deals one more often, and each hand that adds is worth a
/// later hand less its energy. Each later hand is discounted to the
/// hours of work left when it comes. Where the cap leaves no room for a
/// Second Wind, a later hand is dealt from the pool without them
/// (`Later::spent`): a trait whose Rehab keeps the Rare pool a hand's
/// worth of cards is worth those hands once it is gone. With `stays`, the
/// hands are valued with their path cards at the values given (`Stays`).
pub fn later_hands_value(
    e: &RulesEmployee,
    delta: f64,
    traits: Option<&[Held]>,
    ctx: &Context,
    memo: &Memo,
    stays: Option<&Stays>,
) -> f64 {
    if !moves_later_hands(e, delta, traits, ctx) {
        return 0.0;
    }
    let held = e.traits();
    let traits = traits.filter(|t| !same_codes(&codes_of(t), &codes_of(held)));
    let later = later_hand_gain(e, delta, traits, ctx, memo);
    let now = later_trainings(e, ctx, memo);
    let (before, after) = (valued_trainings(e, ctx, memo), &later.taken);
    let longer = if after.len() >= before.len() { &after[..] } else { &before[..] };
    // Each hand where another training follows it, or where it is the
    // last, which is dealt without Cram or Double down. Only the gains
    // some hand takes are worked out: with one training left, only the
    // last hand's.
    let mut need = [false; 2];
    let mut mark = |t: &[Later]| {
        for k in 0..t.len() {
            let share = last_share(t, k);
            need[0] |= share < 1.0;
            need[1] |= share > 0.0;
        }
    };
    mark(&now);
    if *after != before {
        mark(longer);
    }
    let ([hand, last], [gain, last_gain]) = match stays {
        Some(s) => (s.hands(e, ctx, memo, need), s.gains(e, &later, ctx, memo, need)),
        None => (later_hands_now(e, ctx, memo, need), later.gains(e, ctx, memo, need)),
    };
    let dealt = |t: &[Later], k: usize, follows: LaterWorth, last: LaterWorth| {
        let share = last_share(t, k);
        follows.scaled(1.0 - share).plus(last.scaled(share))
    };
    let day = |k: f64| k / e.trainings_per_day;
    let mut total = 0.0;
    for (k, later) in now.iter().enumerate() {
        let gain = dealt(&now, k, gain, last_gain);
        let gain = gain.on(e, day((k + 1) as f64));
        total += later.open() * gain.hand + later.spent * gain.spent;
    }
    if *after != before {
        // The hands it adds or takes away, each a later hand after it,
        // whose value pays for the training a Cram in it takes away.
        let (hand, last) = (hand.plus(gain), last.plus(last_gain));
        total += added_trainings(
            &before,
            after,
            |k| dealt(longer, k as usize - 1, hand, last).on(e, day(k)),
            |k| energy_on(&ctx.energy, day(k)),
        );
    }
    total
}

/// The share of training `k` (from 0) of `t` that is the last: no
/// training follows it.
fn last_share(t: &[Later], k: usize) -> f64 {
    match (t.get(k), t.get(k + 1)) {
        (Some(this), Some(next)) if this.taken > 0.0 => 1.0 - (next.taken / this.taken).min(1.0),
        _ => 1.0,
    }
}

/// Whether an outcome that adds `delta` Luck and leaves `traits` changes
/// any later hand `later_hands_value` counts: later trainings counted, some
/// left, working days to take them in, and the Luck or the traits held
/// changed.
pub fn moves_later_hands(
    e: &RulesEmployee,
    delta: f64,
    traits: Option<&[Held]>,
    ctx: &Context,
) -> bool {
    let changed = traits.is_some_and(|t| !same_codes(&codes_of(t), &codes_of(e.traits())));
    ctx.future_training
        && (delta != 0.0 || changed)
        && working_days(e) > 0.0
        && e.potential_left > 0.0
}

/// The Luck a trait gives its holder (Gambler, Burnout, Diamond in the
/// Rough on Luck) at the employee's tenure.
fn traits_luck(traits: &[Held], ctx: &Context) -> f64 {
    let tenure = ctx.situation.tenure_days;
    traits
        .iter()
        .filter_map(|h| h.code.known().map(|t| own_luck(t, h.arg.as_deref(), tenure)))
        .sum()
}

/// Whether the expected path counts what a card does: it changes only
/// Production, Responsibility or the wage, which the path takes on, and
/// a card is valued at the path's end (`card_value`).
pub(crate) fn on_the_path(c: &Card) -> bool {
    let on = |s: Option<Stat>| matches!(s, Some(Stat::Production | Stat::Responsibility));
    match c.kind {
        Kind::Drill | Kind::Cram | Kind::LongShot | Kind::StudyBuddy => on(c.stat),
        Kind::Retrain => on(c.stat) && on(c.into),
        Kind::Negotiation | Kind::LongContract => true,
        _ => false,
    }
}

/// The later hands after an outcome's Luck and traits: dealt from the pool
/// it leaves (`after_pool`), at its Luck; the trainings left after it, the
/// later Second Winds its hands deal counted (`later_trainings`); and what
/// a later hand gains (`LaterGain::value`), worked out when asked for.
fn later_hand_gain(
    e: &RulesEmployee,
    delta: f64,
    traits: Option<&[Held]>,
    ctx: &Context,
    memo: &Memo,
) -> Rc<LaterGain> {
    let held = e.traits();
    let key = LaterKey::of(e, delta, traits.unwrap_or(held), ctx);
    let after = shown_luck(key.sum);
    let known = memo.later_gains.borrow().iter().find(|g| g.key.is(&key)).cloned();
    if let Some(known) = known {
        return known;
    }
    let now = later_hand(e, ctx, memo);
    let later = after_pool(e, delta, traits.unwrap_or(held), ctx, memo);
    // A Second Wind is weighed against the other cards at a later hand's
    // value now: a hand that gains a little would otherwise flip a Rare
    // hand's pick between Second Wind and Negotiation, which the careers
    // make over many states.
    let taken = if delta == 0.0 && traits.is_none() {
        valued_trainings(e, ctx, memo)
    } else {
        let winds = wind_of(e, ctx, &later, after, now.hand, memo, traits.unwrap_or(held));
        Rc::from(trainings_taken(trainings_left(e), wind_room(e), most_trainings(e), &winds))
    };
    let spent = any_spent(&taken) || any_spent(&later_trainings(e, ctx, memo));
    let gain = Rc::new(LaterGain {
        key,
        luck: after,
        pool: later,
        taken,
        spent,
        value: Cell::new(None),
        last: Cell::new(None),
    });
    memo.later_gains.borrow_mut().push(gain.clone());
    gain
}

/// Whether any of the trainings `t` has no room left for a Second Wind.
fn any_spent(t: &[Later]) -> bool {
    t.iter().any(|x| x.spent > 0.0)
}

/// A later hand dealt from `later` at Luck `luck` against one now (`now`),
/// and the same with no Second Winds where the cap leaves none (`spent`):
/// as dealt and as the last hand (`dealt_hands`).
fn hand_gains(
    e: &RulesEmployee,
    later: &Pool,
    luck: f64,
    management: f64,
    now: [LaterWorth; 2],
    spent: bool,
    need: [bool; 2],
) -> [LaterWorth; 2] {
    let dealt = dealt_hands(e, later, luck, management, spent, need);
    [0, 1].map(|v| match spent {
        false => {
            let gain = dealt[v].hand.minus(now[v].hand);
            LaterWorth { hand: gain, spent: gain }
        }
        true => dealt[v].minus(now[v]),
    })
}

/// The later pool's path cards (`on_the_path`) at a value the caller gives:
/// card pricing's quote where the subject stays, their company as it will
/// be then (the coworkers who retire by then counted). The later hands
/// are valued with them; which card a later hand takes, and so how many
/// later Second Winds it deals, is still counted at the rules' values, as
/// the path is.
pub struct Stays {
    cards: Vec<(Card, f64)>,
    /// The later hand now, and the last one (`last_hand`).
    hand: [Cell<Option<LaterWorth>>; 2],
    /// The pool now with the path cards at their given value.
    pool: std::cell::OnceCell<Pool>,
    /// Each outcome's pool with them, and what a later hand and the last
    /// one gain from it.
    gains: RefCell<Vec<StayGain>>,
}

/// `Stays`' work on one outcome's later hands.
struct StayGain {
    later: Rc<LaterGain>,
    pool: Rc<Pool>,
    gain: [Option<LaterWorth>; 2],
}

impl Stays {
    pub fn new(cards: Vec<(Card, f64)>) -> Stays {
        Stays {
            cards,
            hand: Default::default(),
            pool: Default::default(),
            gains: RefCell::default(),
        }
    }

    /// The same cards at the same values, for another employee's later
    /// hands: none of what these worked out is kept.
    pub fn anew(&self) -> Stays {
        Stays::new(self.cards.clone())
    }

    /// `pool` with its path cards at their given value, a Long shot's
    /// scaled by `scale` (its chance at the pool's Luck over today's).
    fn valued(&self, pool: &Pool, scale: f64) -> Pool {
        let mut pool = pool.clone();
        for c in pool.0.iter_mut().flatten().filter(|c| on_the_path(&c.card)) {
            if let Some((_, v)) = self.cards.iter().find(|x| x.0 == c.card) {
                c.value = if c.card.kind == Kind::LongShot { v * scale } else { *v };
            }
        }
        pool
    }

    /// `later_hands_now` with the path cards at their given value.
    fn hands(
        &self,
        e: &RulesEmployee,
        ctx: &Context,
        memo: &Memo,
        need: [bool; 2],
    ) -> [LaterWorth; 2] {
        let missing = [0, 1].map(|v| need[v] && self.hand[v].get().is_none());
        if missing.contains(&true) {
            let pool = self.pool.get_or_init(|| self.valued(&later_pool(e, ctx, memo), 1.0));
            let (luck, management) = (training_luck(e), ctx.management);
            let got = dealt_hands(e, pool, luck, management, true, missing);
            for v in 0..2 {
                if missing[v] {
                    self.hand[v].set(Some(got[v]));
                }
            }
        }
        [0, 1].map(|v| self.hand[v].get().unwrap_or_default())
    }

    /// `LaterGain::gains` with the path cards at their given value.
    fn gains(
        &self,
        e: &RulesEmployee,
        later: &Rc<LaterGain>,
        ctx: &Context,
        memo: &Memo,
        need: [bool; 2],
    ) -> [LaterWorth; 2] {
        let at = self.gains.borrow().iter().position(|g| g.later.key.is(&later.key));
        let at = at.unwrap_or_else(|| {
            let scale = long_shot_chance_at(later.luck) / long_shot_chance_at(training_luck(e));
            let pool = Rc::new(self.valued(&later.pool, scale));
            let mut gains = self.gains.borrow_mut();
            gains.push(StayGain { later: later.clone(), pool, gain: [None; 2] });
            gains.len() - 1
        });
        let (pool, known) = {
            let g = &self.gains.borrow()[at];
            (g.pool.clone(), g.gain)
        };
        let missing = [0, 1].map(|v| need[v] && known[v].is_none());
        if !missing.contains(&true) {
            return known.map(Option::unwrap_or_default);
        }
        let now = self.hands(e, ctx, memo, missing);
        let got = hand_gains(e, &pool, later.luck, ctx.management, now, later.spent, missing);
        let mut gains = self.gains.borrow_mut();
        let gain = &mut gains[at].gain;
        for v in 0..2 {
            if missing[v] {
                gain[v] = Some(got[v]);
            }
        }
        gain.map(Option::unwrap_or_default)
    }
}

/// The path cards (`on_the_path`) of the pool later hands are dealt from.
pub fn later_path_cards(e: &RulesEmployee, ctx: &Context, memo: &Memo) -> Vec<Card> {
    let mut cards: Vec<Card> = Vec::new();
    for c in later_pool(e, ctx, memo).0.iter().flatten().filter(|c| on_the_path(&c.card)) {
        if !cards.contains(&c.card) {
            cards.push(c.card.clone());
        }
    }
    cards
}

/// A later hand's value now: the best card of a hand dealt from
/// `later_pool`, with Reroll; and the same once the cap leaves no room for
/// a Second Wind.
fn later_hand(e: &RulesEmployee, ctx: &Context, memo: &Memo) -> LaterWorth {
    later_hands_now(e, ctx, memo, [true, false])[0]
}

/// `later_hand` (`[0]`), and the last later hand's value now (`[1]`): dealt
/// without Cram or Double down, which the game deals only where a training
/// follows. Each where `need` asks.
fn later_hands_now(
    e: &RulesEmployee,
    ctx: &Context,
    memo: &Memo,
    need: [bool; 2],
) -> [LaterWorth; 2] {
    let cells = [&memo.later_hand, &memo.last_hand];
    let missing = [0, 1].map(|v| need[v] && cells[v].get().is_none());
    if missing.contains(&true) {
        let pool = later_pool(e, ctx, memo);
        let (luck, management) = (training_luck(e), ctx.management);
        let got = dealt_hands(e, &pool, luck, management, true, missing);
        for v in 0..2 {
            if missing[v] {
                cells[v].set(Some(got[v]));
            }
        }
    }
    [0, 1].map(|v| cells[v].get().unwrap_or_default())
}

/// `pool` without Cram and Double down: the pool of the last hand, after
/// which no training follows.
fn without_crams(pool: &Pool) -> Cow<'_, Pool> {
    let cram = |c: &PoolCard| matches!(c.card.kind, Kind::Cram | Kind::DoubleDown);
    if !pool.0.iter().flatten().any(cram) {
        return Cow::Borrowed(pool);
    }
    let mut pool = pool.clone();
    for cards in pool.0.iter_mut() {
        cards.retain(|c| !cram(c));
    }
    Cow::Owned(pool)
}

/// Each later training's chances to take a Second Wind, by gain (`wind_of`
/// the pool now). Empty without later trainings to count or room under the
/// cap.
fn later_wind(e: &RulesEmployee, ctx: &Context, memo: &Memo) -> Rc<[Winds]> {
    if !ctx.future_training || memo.at_path_end || wind_room(e) <= 0.0 {
        return Rc::from([]);
    }
    memo.later_wind
        .get_or_init(|| {
            let hand = later_hand(e, ctx, memo).hand;
            let pool = later_pool(e, ctx, memo);
            Rc::from(wind_of(e, ctx, &pool, training_luck(e), hand, memo, e.traits()))
        })
        .clone()
}

/// `later_trainings`: the trainings left, from the first, once the later
/// Second Winds their hands deal are counted (`trainings_taken`).
pub fn later_trainings(e: &RulesEmployee, ctx: &Context, memo: &Memo) -> Rc<[Later]> {
    let winds = later_wind(e, ctx, memo);
    let cram = later_cram(e, ctx, memo);
    if winds.is_empty() && cram <= 0.0 {
        return Rc::from(trainings_taken(trainings_left(e), wind_room(e), 0.0, &[]));
    }
    memo.later_taken
        .get_or_init(|| {
            let (left, room, most) = (trainings_left(e), wind_room(e), most_trainings(e));
            Rc::from(trainings_dealt(left, room, most, &winds, cram))
        })
        .clone()
}

/// `later_trainings` before later Crams take trainings away: the count for
/// hands valued whole, whose value already pays for the training their own
/// Cram takes away (`cram_cost`). The path's steps and what each hand gains
/// from a Luck card or trait don't pay for it: they count `later_trainings`.
fn valued_trainings(e: &RulesEmployee, ctx: &Context, memo: &Memo) -> Rc<[Later]> {
    let winds = later_wind(e, ctx, memo);
    // Not kept: with later trainings left out, it is another count.
    if winds.is_empty() {
        return Rc::from(trainings_taken(trainings_left(e), wind_room(e), 0.0, &[]));
    }
    memo.later_valued
        .get_or_init(|| {
            let (left, room, most) = (trainings_left(e), wind_room(e), most_trainings(e));
            Rc::from(trainings_taken(left, room, most, &winds))
        })
        .clone()
}

/// The chance a later hand takes a Cram as its best card, dealt from the
/// pool now at its values there (a Second Wind worth nothing, as for
/// `path_step`). An outcome's Luck or traits deal the later hands rarer,
/// but their Crams are counted at this chance: it moves little. Nothing
/// without later trainings to count.
fn later_cram(e: &RulesEmployee, ctx: &Context, memo: &Memo) -> f64 {
    if !ctx.future_training || memo.at_path_end || trainings_left(e) < 2.0 {
        return 0.0;
    }
    if let Some(chance) = memo.later_cram.get() {
        return chance;
    }
    let pool = later_pool(e, ctx, memo);
    let chance = taken_chances(&pool, training_luck(e), ctx.management)
        .into_iter()
        .filter(|&(r, i, _)| pool.0[r][i].card.kind == Kind::Cram)
        .map(|(_, _, p)| p)
        .sum();
    memo.later_cram.set(Some(chance));
    chance
}

/// The chance each training left takes a card other than a Second Wind,
/// from the first (`later_trainings`): the hands the path counts.
pub fn later_hands(e: &RulesEmployee, ctx: &Context, memo: &Memo) -> Vec<f64> {
    later_trainings(e, ctx, memo).iter().map(Later::hand).collect()
}

/// Each later training's chances to take a Second Wind, by gain, from the
/// first: the chance a hand dealt from `pool` at Luck `luck` takes it as
/// its best card, as the careers pick:
/// - A Second Wind is worth its trainings after the ones left, each a later
///   hand less its energy (`wind_value`). That hand is `hand` with its own
///   later Second Winds: one may turn up in it too.
/// - A hand whose best card is Reroll is dealt again.
/// - The other cards are worth a day's change over the days left, fewer at
///   each later training; a Second Wind's trainings come when they come,
///   so it is worth as much at any training.
/// - A later hand whose best card brings a bad trait (Cut corners, a Wild
///   Card's bad ones) adds its Rehab to the Rare hands from then on. A Rare
///   pool short of a hand then deals one, and a full one deals its Second
///   Wind beside a Wild Card more often: each training's chances are those
///   of the pool with a Rehab, by the chance an earlier one brought a bad
///   trait. A Wild Card's bad traits are those it can deal beside `held`,
///   the traits the employee holds when those hands come.
fn wind_of(
    e: &RulesEmployee,
    ctx: &Context,
    pool: &Pool,
    luck: f64,
    hand: Worth,
    memo: &Memo,
    held: &[Held],
) -> Vec<Winds> {
    let count = most_trainings(e).min(trainings_left(e) + wind_room(e));
    if wind_room(e) <= 0.0 || hours_left(e) <= 0.0 || count < 1.0 {
        return Vec::new();
    }
    let mut valued = pool.clone();
    let mut any = false;
    for c in valued.0.iter_mut().flatten().filter(|c| c.card.kind == Kind::SecondWind) {
        c.value = wind_value(e, ctx, c.card.gain, hand);
        any |= c.value > 0.0;
    }
    if !any {
        return Vec::new();
    }
    let dealt = reroll_worth(&valued, luck, ctx.management, false);
    for c in valued.0.iter_mut().flatten().filter(|c| c.card.kind == Kind::SecondWind) {
        c.value = wind_value(e, ctx, c.card.gain, dealt);
    }
    valued.0[1].push(PoolCard::worth(Card::new(Kind::Reroll), dealt));
    let odds = hand_odds(luck, ctx.management, false);
    // A bad trait changes the hands only where the Rare ones hold no Rehab
    // yet: another is in the same group.
    let rehab = if valued.0[2].iter().any(|c| c.card.kind == Kind::Rehab) {
        None
    } else {
        rehab_card(e, ctx, &valued, memo)
    };
    let risk = match rehab {
        Some(_) => wild_card_risk(&codes_of(held), ctx.situation.gender.as_deref()).unwrap_or(0.0),
        None => 0.0,
    };
    let picks = WindPicks {
        employee: e,
        rate: rate_of(e),
        count: count as usize,
        risk,
        bad: rehab.is_some(),
    };
    let mut rows: [Option<Vec<Picked>>; 5] = Default::default();
    for (r, row) in rows.iter_mut().enumerate() {
        if odds[r] > 0.0 && valued.0[r].len() as f64 >= CFG.hand_size {
            *row = Some(picks.of(&valued.0[r]));
        }
    }
    let now = combined_picks(&rows, &odds, picks.count);
    let bad = now.iter().any(|t| t.1 > 0.0);
    let Some(rehab) = rehab.filter(|_| bad) else {
        return now.into_iter().map(|t| t.0).collect();
    };
    let mut rare = valued.0[2].clone();
    rare.push(rehab);
    rows[2] = (odds[2] > 0.0 && rare.len() as f64 >= CFG.hand_size).then(|| picks.of(&rare));
    let after = combined_picks(&rows, &odds, picks.count);
    // The chance an earlier later training brought a bad trait.
    let mut held = 0.0;
    let mut winds = Vec::with_capacity(picks.count);
    for (t, (a, bad)) in now.into_iter().enumerate() {
        let mut found: Winds = a.into_iter().map(|(g, p)| (g, p * (1.0 - held))).collect();
        for &(g, p) in after.get(t).map_or(&[][..], |x| &x.0[..]) {
            match found.iter_mut().find(|w| w.0 == g) {
                Some(w) => w.1 += p * held,
                None => found.push((g, p * held)),
            }
        }
        winds.push(found);
        held += (1.0 - held) * bad;
    }
    winds
}

/// What `wind_of` picks from one rarity's cards at each later training,
/// before its share of the hands: the chances its Second Winds are the
/// best card (by gain), that Reroll is, and that a card bringing a bad
/// trait is.
#[derive(Clone, Default)]
struct Picked {
    winds: Winds,
    reroll: f64,
    bad: f64,
}

/// The later trainings `wind_of` counts, and how it weighs their cards.
struct WindPicks<'a> {
    employee: &'a RulesEmployee,
    rate: f64,
    count: usize,
    /// The share of a Wild Card's traits that are bad.
    risk: f64,
    /// Whether to count the cards that bring a bad trait.
    bad: bool,
}

impl WindPicks<'_> {
    fn of(&self, cards: &[PoolCard]) -> Vec<Picked> {
        let k = CFG.hand_size;
        let groups = HandGroups::of(cards);
        let base: Vec<f64> = cards.iter().map(|c| c.value).collect();
        // The cards weigh the same at every training without a Second Wind
        // or one with a part set apart.
        let wind = |c: &PoolCard| c.card.kind == Kind::SecondWind && c.value > 0.0;
        let apart = |c: &PoolCard| c.card.kind != Kind::Reroll && !c.apart.is_none();
        let moves = cards.iter().any(|c| wind(c) || apart(c));
        let mut picked: Vec<Picked> = Vec::with_capacity(self.count);
        for t in 1..=self.count {
            if !moves && let Some(first) = picked.first() {
                picked.push(first.clone());
                continue;
            }
            let at = t as f64 / self.rate;
            let scale = 1.0 / share_left(self.employee, at);
            let mut values = base.clone();
            for (v, c) in values.iter_mut().zip(cards) {
                if wind(c) {
                    *v *= scale;
                } else if !c.apart.is_none() && scale.is_finite() {
                    *v = Worth { value: *v, apart: c.apart }.on(self.employee, at) * scale;
                }
            }
            let mut p = Picked::default();
            for (i, c) in cards.iter().enumerate() {
                let wind = wind(c);
                let risk = match c.card.kind {
                    Kind::CutCorners if self.bad => 1.0,
                    Kind::WildCard if self.bad => self.risk,
                    _ => 0.0,
                };
                if !wind && c.card.kind != Kind::Reroll && risk == 0.0 {
                    continue;
                }
                let chance = groups.best_chance(&values, i, k);
                if risk > 0.0 {
                    p.bad += chance * risk;
                } else if !wind {
                    p.reroll += chance;
                } else {
                    match p.winds.iter_mut().find(|w| w.0 == c.card.gain) {
                        Some(w) => w.1 += chance,
                        None => p.winds.push((c.card.gain, chance)),
                    }
                }
            }
            picked.push(p);
        }
        picked
    }
}

/// Each later training's chances to take a Second Wind, by gain, and to
/// bring a bad trait, over the rarities a hand is dealt at (`rows`, those
/// that deal one), a hand whose best card is Reroll dealt again.
fn combined_picks(
    rows: &[Option<Vec<Picked>>; 5],
    odds: &[f64; 5],
    count: usize,
) -> Vec<(Winds, f64)> {
    let norm: f64 = (0..5).filter(|&r| rows[r].is_some()).map(|r| odds[r]).sum();
    if norm == 0.0 {
        return Vec::new();
    }
    (0..count)
        .map(|t| {
            let (mut winds, mut reroll, mut bad): (Winds, f64, f64) = (Vec::new(), 0.0, 0.0);
            for (r, row) in rows.iter().enumerate() {
                let Some(p) = row.as_ref().map(|row| &row[t]) else {
                    continue;
                };
                let share = odds[r] / norm;
                reroll += share * p.reroll;
                bad += share * p.bad;
                for &(g, chance) in &p.winds {
                    match winds.iter_mut().find(|w| w.0 == g) {
                        Some(w) => w.1 += share * chance,
                        None => winds.push((g, share * chance)),
                    }
                }
            }
            for w in winds.iter_mut() {
                w.1 /= 1.0 - reroll;
            }
            (winds, bad / (1.0 - reroll))
        })
        .collect()
}

/// The Rehab a later bad trait adds to the Rare hands: that of the bad
/// trait the Cut corners worth most names (the likeliest taken), worth
/// losing the trait. None when the pool holds no Cut corners.
fn rehab_card(e: &RulesEmployee, ctx: &Context, pool: &Pool, memo: &Memo) -> Option<PoolCard> {
    let cut = pool.0[1]
        .iter()
        .filter(|c| c.card.kind == Kind::CutCorners)
        .max_by(|a, b| a.value.total_cmp(&b.value))?;
    let code = cut.card.code.clone()?;
    let lost = gained(&code, e, ctx, Some(memo));
    Some(PoolCard::without(code, lost, e))
}

/// A Second Wind dealt in a later hand, as `second_wind_value` prices one
/// at a training's `hand`: its trainings after the ones left.
fn wind_value(e: &RulesEmployee, ctx: &Context, gain: f64, hand: Worth) -> f64 {
    let mut total = 0.0;
    let mut j = 1.0;
    while j <= gain {
        let until = (e.potential_left + j) / e.trainings_per_day;
        total += (hand.on(e, until) - energy_on(&ctx.energy, until)).max(0.0);
        j += 1.0;
    }
    total
}

/// The pool a later training deals from after an outcome that adds `delta`
/// Luck and leaves `traits`. The cards the path counts keep their value
/// now, their Long shots at the new chance: what the outcome does to them
/// is in the card's own value at the path's end. Two or more traits gained
/// at once (Two new habits) combine each one's pool: a card stays if each
/// leaves it, and each one's change to its value adds up.
/// Bad traits gained change only the cards they rule out or add
/// (`with_bad_traits`). A Health kick's day is worth what the good traits
/// gained earn on it too (`kick_gains`).
fn after_pool(
    e: &RulesEmployee,
    delta: f64,
    traits: &[Held],
    ctx: &Context,
    memo: &Memo,
) -> Rc<Pool> {
    let held = e.traits();
    let key = LaterKey::of(e, delta, traits, ctx);
    let after = shown_luck(key.sum);
    let known = memo.later_pools.borrow().iter().find(|p| p.key.is(&key)).map(|p| p.pool.clone());
    if let Some(pool) = known {
        return pool;
    }
    let now = later_pool(e, ctx, memo);
    let codes = &key.codes;
    let held_codes = codes_of(held);
    let gained: Vec<&Held> = traits.iter().filter(|h| !held_codes.contains(&h.code)).collect();
    let only_gains = held_codes.iter().all(|c| codes.contains(c));
    let bad_only = !gained.is_empty()
        && gained.iter().all(|h| is_negative(Some(&h.code)))
        && traits_luck(traits, ctx) == traits_luck(held, ctx);
    let pool = if only_gains && bad_only {
        let base = if delta == 0.0 {
            later_pool(e, ctx, memo)
        } else {
            after_pool(e, delta, held, ctx, memo)
        };
        with_bad_traits(e, &base, &gained, ctx, memo)
    } else if delta == 0.0 && only_gains && gained.len() >= 2 {
        let singles: Vec<Rc<Pool>> = gained
            .iter()
            .map(|&h| {
                let mut one = held.to_vec();
                one.push(h.clone());
                after_pool(e, 0.0, &one, ctx, memo)
            })
            .collect();
        combined_pool(&now, &singles)
    } else {
        let mut next = e.clone();
        // A boost is for the next hand only (`later_pool`).
        next.training_boost = false;
        next.luck = e.luck + delta;
        next.training_luck = Some(key.sum);
        next.traits = Some(Rc::from(traits));
        let no_future = Context { future_training: false, ..ctx.clone() };
        let next_memo = Memo::default();
        // Second Wind, Cram and Double down keep their value now, as the
        // path's cards do. They are worth the hands after them, and pricing
        // those again for every outcome would cost more than all the rest.
        let listed: Vec<&PoolCard> = now.0.iter().flatten().collect();
        let at = Cell::new(0);
        let kept = |c: &Card| -> Result<Option<f64>, Infallible> {
            let now_value = || find_from(&listed, c, &at).map(|x| x.value);
            let value = match c.kind {
                Kind::HabitPair => None,
                Kind::SecondWind | Kind::Cram | Kind::DoubleDown => {
                    now_value().or_else(|| card_value(&next, c, &no_future, 0.0, &next_memo))
                }
                _ if on_the_path(c) => {
                    now_value().or_else(|| card_value(&next, c, &no_future, 0.0, &next_memo))
                }
                _ => card_value(&next, c, &no_future, 0.0, &next_memo),
            };
            Ok(value)
        };
        let mut later =
            model_only(card_pool(&next, &no_future, &Price::Given(&kept), 0.0, &next_memo));
        later.0[1].retain(|c| c.card.kind != Kind::Reroll);
        for c in later.0.iter_mut().flatten().filter(|c| c.card.kind == Kind::HealthKick) {
            c.value += kick_gains(&next, &c.card, &gained, &no_future);
            c.apart.whole = c.value;
        }
        let scale = long_shot_chance_at(after) / long_shot_chance_at(training_luck(e));
        for (cards, before) in later.0.iter_mut().zip(now.0.iter()) {
            let before: Vec<&PoolCard> = before.iter().collect();
            let at = Cell::new(0);
            for c in cards.iter_mut().filter(|c| on_the_path(&c.card)) {
                if let Some(b) = find_from(&before, &c.card, &at) {
                    c.value = if c.card.kind == Kind::LongShot { b.value * scale } else { b.value };
                }
            }
        }
        later
    };
    let pool = Rc::new(pool);
    memo.later_pools.borrow_mut().push(LaterPool { key, pool: pool.clone() });
    pool
}

/// What the traits `gained` since the report add to a Health kick `kick`
/// on `e`, whose days are counted at the hourly profit the report gives
/// (`new_card_value`): what each earns over the working life with the kick
/// (the day it adds, a year younger on every day) over what it earns
/// without it. Recruiter scouts the seats the other Recruiters leave over
/// on that day (`Context::recruiter_kick`).
fn kick_gains(e: &RulesEmployee, kick: &Card, gained: &[&Held], ctx: &Context) -> f64 {
    if gained.is_empty() {
        return 0.0;
    }
    let mut kicked = e.clone();
    other_changes(e, kick, &mut kicked, &mut Vec::new());
    let earns = |h: &Held, e: &RulesEmployee| {
        trait_value(&h.code, e, ctx, h.arg.clone(), /* held */ true).value.unwrap_or(0.0)
    };
    gained
        .iter()
        .map(|h| match h.code.known() {
            Some(Trait::Recruiter) => ctx.recruiter_kick.unwrap_or(0.0) * kick.delta,
            Some(_) => earns(h, &kicked) - earns(h, e),
            None => 0.0,
        })
        .sum()
}

/// The first card of `list` that is `c`, searched from `at` on and then
/// from the start, `at` left after it: a pool's cards are looked up in
/// about the order they are listed. Equal cards of a pool share a value,
/// so which of them is found doesn't matter.
fn find_from<'a>(list: &[&'a PoolCard], c: &Card, at: &Cell<usize>) -> Option<&'a PoolCard> {
    let from = at.get().min(list.len());
    let k = list[from..]
        .iter()
        .position(|x| x.card == *c)
        .map(|k| k + from)
        .or_else(|| list[..from].iter().position(|x| x.card == *c))?;
    at.set(k + 1);
    Some(list[k])
}

/// The pool after bad traits gained (Cut corners', a Wild Card's), from the
/// pool without them: the habits and Cut corners they rule out leave it,
/// and each one's Rehab joins the Rare hands (Rehab all the Legendary ones,
/// from two bad traits held), at what holding it costs (`rehab_card`). The
/// other cards keep their value: a bad trait is worth its Rehab to the
/// later hands, and pricing every card again for each one would cost more
/// than all the rest.
fn with_bad_traits(
    e: &RulesEmployee,
    base: &Pool,
    gained_now: &[&Held],
    ctx: &Context,
    memo: &Memo,
) -> Pool {
    let ruled_out = |t: &Code| {
        gained_now.iter().any(|g| g.code == *t || t.known().is_some_and(|t| conflicts(&g.code, t)))
    };
    let mut pool = base.clone();
    for cards in pool.0.iter_mut() {
        cards.retain(|c| match c.card.kind {
            Kind::Habit | Kind::CutCorners => !c.card.code.as_ref().is_some_and(&ruled_out),
            Kind::HabitPair => !c.card.codes.iter().flat_map(|cs| cs.iter()).any(&ruled_out),
            _ => true,
        });
    }
    let mut added = Worth::default();
    for g in gained_now {
        let lost = gained(&g.code, e, ctx, Some(memo));
        let rehab = PoolCard::without(g.code.clone(), lost, e);
        added = added.plus(rehab.taken());
        pool.0[2].push(rehab);
    }
    let held: Vec<&Held> = e.traits().iter().filter(|h| is_negative(Some(&h.code))).collect();
    if held.len() + gained_now.len() >= 2 {
        match pool.0[4].iter_mut().find(|c| c.card.kind == Kind::RehabAll) {
            Some(all) => {
                all.value += added.value;
                all.apart = all.apart.plus(added.apart);
            }
            None => {
                for h in held {
                    let lost = trait_value(&h.code, e, ctx, h.arg.clone(), /* held */ true);
                    let rehab = PoolCard::without(h.code.clone(), Gained::of(&lost), e);
                    added = added.plus(rehab.taken());
                }
                pool.0[4].push(PoolCard::worth(Card::new(Kind::RehabAll), added));
            }
        }
    }
    pool
}

/// The pool after several traits gained, from the pool now and each one's
/// (`after_pool`): a card of the pool now stays if every one's pool holds
/// it, its value now plus each one's change to it. A trait gained only
/// takes cards out of the pool, so each one's pool lists its cards in the
/// order of the pool now.
fn combined_pool(now: &Pool, singles: &[Rc<Pool>]) -> Pool {
    let mut pool = Pool::default();
    for (r, cards) in now.0.iter().enumerate() {
        let mut at = vec![0; singles.len()];
        for c in cards {
            let mut worth = c.taken();
            let mut kept = true;
            for (i, single) in singles.iter().enumerate() {
                let rest = &single.0[r][at[i]..];
                match rest.iter().position(|x| x.card == c.card) {
                    Some(k) => {
                        worth = worth.plus(rest[k].taken().minus(c.taken()));
                        at[i] += k + 1;
                    }
                    None => kept = false,
                }
            }
            if kept {
                pool.0[r].push(PoolCard::worth(c.card.clone(), worth));
            }
        }
    }
    pool
}

/// The hands a later training deals from, each card priced as today with
/// no training after it, Reroll left out.
fn later_pool(e: &RulesEmployee, ctx: &Context, memo: &Memo) -> Rc<Pool> {
    if let Some(pool) = memo.luck_pool.borrow().clone() {
        return pool;
    }
    // Trait values don't depend on futureTraining, so the memo's carry over.
    let no_future = Context { future_training: false, ..ctx.clone() };
    // A boost held now is for the next hand only: later ones are dealt
    // without it, so they hold a Double down. The memo keeps one pool for
    // the employee, whether a boosted hand's cards (`later_training`) or
    // the employee's own asked for it first.
    let plain;
    let e = if e.training_boost {
        plain = RulesEmployee { training_boost: false, ..e.clone() };
        &plain
    } else {
        e
    };
    let mut pool = model_only(card_pool(e, &no_future, &Price::Model, 0.0, memo));
    pool.0[1].retain(|c| c.card.kind != Kind::Reroll);
    let pool = Rc::new(pool);
    *memo.luck_pool.borrow_mut() = Some(pool.clone());
    pool
}

// --- The expected path ---

/// What a later training adds on average: the stat changes of each hand's
/// best card, over the rarities a hand is dealt at.
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct PathStep {
    pub production: f64,
    pub responsibility: f64,
    /// The wage per paid point, over the PP's value (Negotiation's drop).
    pub wage_expectation: f64,
    /// The base expectation Negotiation and Long contract lower.
    pub drop: f64,
    /// What a later training adds once they would cross the floor: the
    /// hands are dealt without them.
    pub floored: PathStats,
    /// What the hands dealt without them take in cards that change no stat
    /// (habits, Luck, a Second Wind), over what the hands with them take,
    /// at the rules' values: a hand whose Negotiation or Long contract a
    /// card taken before it blocks takes its next best card, and the path
    /// counts only the stats that card changes (`blocked_value`).
    pub replaced: Worth,
    /// Only where a trait compares Production (`production_compared`): the
    /// chance a later training's best card raises Production by 1, 2, 3
    /// and 4 points or more.
    pub rises: [f64; 4],
    /// The same where a hand takes no card raising Production by more than
    /// 0, 1, 2 or 3 points (`path_stop`): the best of the cards that don't,
    /// or the smallest rise where all do.
    pub held: [HeldStep; 4],
}

/// A later training held to a rise of Production (`PathStep::held`): the
/// chance it raises Production by 1, 2, 3 and 4 points or more, its other
/// stat changes, and the base expectation it lowers.
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct HeldStep {
    pub rises: [f64; 4],
    pub stats: PathStats,
    pub drop: f64,
}

/// A later training's average stat changes.
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct PathStats {
    pub production: f64,
    pub responsibility: f64,
    pub wage_expectation: f64,
}

/// The employee once the trainings left are taken, and the share of the
/// working days the cards are valued at them.
pub struct PathEnd {
    pub employee: RulesEmployee,
    pub weight: f64,
    /// The step and the trainings the path counts.
    pub step: PathStep,
    pub count: f64,
    /// Where a trait compares Production: where the path stops short of
    /// one (`path_stops`).
    pub stops: Option<PathStops>,
    /// What going from the employee to the path's end does to the standing
    /// traits (`peer_shift`).
    shift: f64,
    memo: Memo,
}

/// Each card's chance to be the best of a hand of `k` different groups,
/// dealt as `expected_best` deals them; of equal values the first listed
/// counts as the best.
pub fn best_chances(cards: &[PoolCard], k: f64) -> Vec<f64> {
    let groups = HandGroups::of(cards);
    let values: Vec<f64> = cards.iter().map(|c| c.value).collect();
    (0..cards.len()).map(|i| groups.best_chance(&values, i, k)).collect()
}

/// The groups a hand deals cards from (`hand_group`): each card's group
/// and each group's size.
struct HandGroups {
    of: Vec<usize>,
    sizes: Vec<f64>,
}

impl HandGroups {
    fn of(cards: &[PoolCard]) -> HandGroups {
        HandGroups::keyed(cards.iter().map(|c| hand_group(&c.card)))
    }

    fn keyed(groups: impl ExactSizeIterator<Item = u32>) -> HandGroups {
        let mut keys: Vec<u32> = Vec::new();
        let mut of = Vec::with_capacity(groups.len());
        for key in groups {
            of.push(match keys.iter().position(|&x| x == key) {
                Some(g) => g,
                None => {
                    keys.push(key);
                    keys.len() - 1
                }
            });
        }
        let mut sizes = vec![0.0; keys.len()];
        for &g in &of {
            sizes[g] += 1.0;
        }
        HandGroups { of, sizes }
    }

    /// The chance card `i`, the cards worth `values`, is the best of a hand
    /// of `k` different groups (`best_chances`).
    fn best_chance(&self, values: &[f64], i: usize, k: f64) -> f64 {
        let n = self.sizes.len();
        let take = (k.max(0.0) as usize).min(n);
        if take == 0 {
            return 0.0;
        }
        let hands = choose(n as f64, take as f64);
        let mut beaten = vec![0.0; n];
        for (j, &d) in values.iter().enumerate() {
            if d < values[i] || d == values[i] && j > i {
                beaten[self.of[j]] += 1.0;
            }
        }
        // The elementary symmetric sum of order take - 1 over the other
        // groups' chances of a card below this one.
        let mut sums = vec![0.0; take];
        sums[0] = 1.0;
        for g in (0..n).filter(|&g| g != self.of[i]) {
            let f = beaten[g] / self.sizes[g];
            for t in (1..take).rev() {
                sums[t] += sums[t - 1] * f;
            }
        }
        sums[take - 1] / hands / self.sizes[self.of[i]]
    }
}

/// Each card's chance to be the best of a later hand dealt from `pool` at
/// Luck `luck`, over the rarities: (rarity, index, chance).
fn taken_chances(pool: &Pool, luck: f64, management: f64) -> Vec<(usize, usize, f64)> {
    let k = CFG.hand_size;
    let odds = hand_odds(luck, management, false);
    let open: Vec<usize> = (0..5)
        .filter(|&r| odds[r] > 0.0 && (pool.0[r].len() + usize::from(r == 1)) as f64 >= k)
        .collect();
    let norm = open.iter().fold(0.0, |s, &r| s + odds[r]);
    let mut taken = Vec::new();
    if norm > 0.0 {
        for &r in &open {
            let cards = &pool.0[r];
            for (i, chance) in best_chances(cards, k).into_iter().enumerate() {
                let p = odds[r] / norm * chance;
                if p != 0.0 {
                    taken.push((r, i, p));
                }
            }
        }
    }
    taken
}

/// `path_step`: what a later training adds on average, each hand's best
/// card picked at its value now (`later_pool`). A Second Wind is worth
/// nothing there: a hand that takes one isn't counted (`later_hands`).
pub fn path_step(e: &RulesEmployee, ctx: &Context, memo: &Memo) -> PathStep {
    if let Some(step) = memo.path_step.get() {
        return step;
    }
    let pool = later_pool(e, ctx, memo);
    let luck = training_luck(e);
    let taken = taken_stats(e, ctx, &pool, luck);
    let mut step = PathStep {
        production: taken.stats.production,
        responsibility: taken.stats.responsibility,
        wage_expectation: taken.stats.wage_expectation,
        drop: taken.drop,
        ..PathStep::default()
    };
    // Past the floor the game deals no Negotiation or Long contract.
    if taken.drop > 0.0 {
        let mut floored = (*pool).clone();
        for cards in &mut floored.0 {
            cards.retain(|c| !lowers_expectation(c.card.kind));
        }
        let without = taken_stats(e, ctx, &floored, luck);
        step.floored = without.stats;
        step.replaced = without.off_path.minus(taken.off_path);
    }
    if production_compared(e, ctx) {
        (step.rises, step.held) = held_steps(e, ctx, &pool, luck);
    }
    memo.path_step.set(Some(step));
    step
}

/// `PathStep::rises` and `PathStep::held` for later hands dealt from `pool`:
/// a held hand takes its best card raising Production by at most so many
/// points, or where every card of it raises it more, the one raising it
/// least.
fn held_steps(
    e: &RulesEmployee,
    ctx: &Context,
    pool: &Pool,
    luck: f64,
) -> ([f64; 4], [HeldStep; 4]) {
    let outcomes: Vec<Vec<Vec<Outcome>>> = pool
        .0
        .iter()
        .map(|cards| cards.iter().map(|c| card_outcomes(e, &c.card, ctx)).collect())
        .collect();
    let rise = |o: &Outcome| (o.next.production - e.production).round();
    let floor = pool.0.iter().flatten().fold(0.0_f64, |a, c| a.min(c.value));
    let take = |held: &Pool| {
        let mut step = HeldStep::default();
        for (r, i, p) in taken_chances(held, luck, ctx.management) {
            let card = &held.0[r][i].card;
            for o in &outcomes[r][i] {
                let q = p * o.probability;
                let up = rise(o);
                if up >= 1.0 {
                    step.rises[(up.min(4.0) - 1.0) as usize] += q;
                }
                step.stats.production += q * (o.next.production - e.production);
                step.stats.responsibility += q * (o.next.responsibility - e.responsibility);
                step.stats.wage_expectation += q * (o.next.wage_expectation - e.wage_expectation);
                if lowers_expectation(card.kind) {
                    step.drop += q * card.drop;
                }
            }
        }
        step
    };
    let rises = take(pool).rises;
    let mut held = [HeldStep::default(); 4];
    for (most, step) in held.iter_mut().enumerate() {
        let mut limited = pool.clone();
        for (r, cards) in limited.0.iter_mut().enumerate() {
            for (i, c) in cards.iter_mut().enumerate() {
                let r = outcomes[r][i].iter().fold(0.0_f64, |a, o| a.max(rise(o)));
                if r > most as f64 {
                    c.value = floor - 1e9 * r;
                }
            }
        }
        *step = take(&limited);
    }
    (rises, held)
}

/// What a hand dealt from `pool` adds on average, its best card taken
/// (`taken_stats`).
struct Taken {
    stats: PathStats,
    /// The base expectation its Negotiation or Long contract lowers.
    drop: f64,
    /// What its best cards that change no stat are worth: the path counts
    /// nothing of them.
    off_path: Worth,
}

/// The stat changes a hand dealt from `pool` adds on average, its best card
/// taken, and the base expectation its Negotiation or Long contract lowers.
fn taken_stats(e: &RulesEmployee, ctx: &Context, pool: &Pool, luck: f64) -> Taken {
    let mut taken = Taken { stats: PathStats::default(), drop: 0.0, off_path: Worth::default() };
    for (r, i, p) in taken_chances(pool, luck, ctx.management) {
        let PoolCard { card, .. } = &pool.0[r][i];
        let lowers = lowers_expectation(card.kind);
        let mut change = PathStats::default();
        for o in card_outcomes(e, card, ctx) {
            change.production += o.probability * (o.next.production - e.production);
            change.responsibility += o.probability * (o.next.responsibility - e.responsibility);
            change.wage_expectation +=
                o.probability * (o.next.wage_expectation - e.wage_expectation);
            if lowers {
                taken.drop += p * o.probability * card.drop;
            }
        }
        taken.stats.production += p * change.production;
        taken.stats.responsibility += p * change.responsibility;
        taken.stats.wage_expectation += p * change.wage_expectation;
        if !lowers && change == PathStats::default() {
            taken.off_path = taken.off_path.plus(pool.0[r][i].taken().scaled(p));
        }
    }
    taken
}

/// The employee after `count` trainings that each add `step`, those past
/// the Negotiation floor `step.floored`: the wage follows the paid
/// Production and the expectation, a Climber's raise the paid Production
/// only, as a card's do; Responsibility moves happiness and the bonus, as
/// the projection reads them.
pub fn path_employee(e: &RulesEmployee, step: &PathStep, count: f64) -> RulesEmployee {
    path_employee_stopped(e, step, count, None)
}

/// `path_employee` on a path that stops short of a comparison (`path_stop`):
/// the Production it adds on average, and what the trainings held short of
/// it take in place of the step's other stat changes.
pub fn path_employee_stopped(
    e: &RulesEmployee,
    step: &PathStep,
    count: f64,
    stop: Option<PathStop>,
) -> RulesEmployee {
    let mut next = e.clone();
    // The trainings that lower the expectation until the floor, then the
    // rest.
    let lowering = if step.drop > 0.0 { count.min(negotiation_room(e) / step.drop) } else { count };
    let past = count - lowering;
    let add = |now: f64, floored: f64| lowering * now + past * floored;
    let (mut held, mut held_drop) =
        stop.map_or((PathStats::default(), 0.0), |s| (s.held, s.held_drop));
    // The held trainings lower the expectation no further than the floor.
    let room = (negotiation_room(e) - lowering * step.drop).max(0.0);
    if held_drop > room {
        let kept = room / held_drop;
        held_drop = room;
        held.wage_expectation *= if held.wage_expectation < 0.0 { kept } else { 1.0 };
    }
    next.production = match stop {
        Some(s) => e.production + s.gain,
        None => e.production + add(step.production, step.floored.production),
    };
    next.responsibility = e.responsibility
        + add(step.responsibility, step.floored.responsibility)
        + held.responsibility;
    // Each Responsibility point adds its happiness up to the cap, and each
    // point of happiness a point of production bonus.
    let gain = happiness_gain(
        CFG.responsibility_happiness * (next.responsibility - e.responsibility),
        e.happiness,
    );
    let felt = match e.happiness {
        Some(h) => {
            let happiness = (h + gain).clamp(0.0, CFG.happiness_max);
            next.happiness = Some(happiness);
            happiness - h
        }
        None => gain,
    };
    next.bonus = e.bonus + felt / 100.0;
    let expectation = (e.wage_expectation
        + add(step.wage_expectation, step.floored.wage_expectation)
        + held.wage_expectation)
        .max(0.0);
    next.negotiation_expectation =
        e.negotiation_expectation.map(|n| n - lowering * step.drop - held_drop);
    let factor = if e.wage_expectation > 0.0 { expectation / e.wage_expectation } else { 1.0 };
    let paid = paid_production(&next) / paid_production(e);
    next.wage = e.wage.map(|w| w * factor * paid);
    next.wage_expectation = expectation;
    next.climber_raise = e.climber_raise.map(|raise| raise * paid);
    next
}

/// A Negotiation or Long contract's outcome `now` with the later trainings
/// taken after it: the path from the lowered expectation. It reaches the
/// floor sooner, and the trainings past it take other cards.
pub fn lowered_end(now: &Outcome, step: &PathStep, count: f64) -> Outcome {
    path_outcome(now, step, count, None)
}

/// Outcome `now` with the later trainings taken after it, from its own
/// stats, on a path stopped short of a comparison (`path_employee_stopped`).
pub fn path_outcome(now: &Outcome, step: &PathStep, count: f64, stop: Option<PathStop>) -> Outcome {
    let next = path_employee_stopped(&now.next, step, count, stop);
    let moved = ["production", "responsibility", "wage", "wageExpectation"];
    let moved = [&moved[..], &["negotiationExpectation", "climberRaise"]].concat();
    let mut set: Vec<FieldChange> = now
        .set
        .iter()
        .filter(|f| !moved.contains(&f.name))
        .map(|f| FieldChange { name: f.name, value: f.value })
        .collect();
    set.push(FieldChange { name: "production", value: next.production });
    set.push(FieldChange { name: "responsibility", value: next.responsibility });
    if let Some(wage) = next.wage {
        set.push(FieldChange { name: "wage", value: wage });
    }
    set.push(FieldChange { name: "wageExpectation", value: next.wage_expectation });
    if let Some(value) = next.negotiation_expectation {
        set.push(FieldChange { name: "negotiationExpectation", value });
    }
    set.push(FieldChange { name: "climberRaise", value: next.climber_raise.unwrap_or(0.0) });
    Outcome {
        probability: now.probability,
        arg: now.arg.clone(),
        next,
        traits: now.traits.clone(),
        set,
    }
}

/// What the later hands whose Negotiation or Long contract a card taken
/// now blocks take in their place beyond the stats the path counts for
/// them (`PathStep::replaced`): the employee `e` on a path of `count`
/// trainings with `before` room above the floor without the card and
/// `after` with it. The path lowers the expectation over its first
/// trainings, so the card blocks those from where its room runs out to
/// where the room without it would have; each is discounted to the working
/// days left when it comes, as a later hand is.
pub fn blocked_value(
    e: &RulesEmployee,
    step: &PathStep,
    count: f64,
    before: f64,
    after: f64,
) -> f64 {
    if step.replaced == Worth::default() || step.drop <= 0.0 {
        return 0.0;
    }
    let lowering = |room: f64| count.min(room.max(0.0) / step.drop);
    let (from, to) = (lowering(after), lowering(before));
    let rate = rate_of(e);
    let mut total = 0.0;
    let mut k = from.floor();
    while k < to {
        let share = (to.min(k + 1.0) - from.max(k)).max(0.0);
        total += share * step.replaced.on(e, (k + 1.0) / rate);
        k += 1.0;
    }
    total
}

/// The trainings left, as whole trainings.
pub fn trainings_left(e: &RulesEmployee) -> f64 {
    e.potential_left.max(0.0).floor()
}

/// Trainings a day as the rules read them: unknown, or 0 or less, is 1.
pub fn rate_of(e: &RulesEmployee) -> f64 {
    if e.trainings_per_day > 0.0 { e.trainings_per_day } else { 1.0 }
}

/// The share of the trainings left taken, on average over day `day` (from
/// 0) of the working days: training k comes k / rate days on, as
/// `future_luck_value` has it, `hands` the chance it takes a card
/// (`later_hands`). On the day of a return, `away` days from now, over the
/// part of it worked: the trainings taken before the return count whole.
pub fn path_share(hands: &[f64], rate: f64, day: f64, away: f64) -> f64 {
    let count: f64 = hands.iter().sum();
    if count <= 0.0 {
        return 0.0;
    }
    let end = day + 1.0;
    let start = if away < end { day.max(away) } else { day };
    let mut share = 0.0;
    for (k, chance) in hands.iter().enumerate() {
        share += chance * ((end - (k + 1) as f64 / rate) / (end - start)).clamp(0.0, 1.0);
    }
    share / count
}

/// The share of the working days' value counted at the path's end: the
/// trainings left's share taken, on average over the `days` left, the
/// first `away` of which earn nothing.
fn path_weight(hands: &[f64], rate: f64, days: f64, away: f64) -> f64 {
    let count: f64 = hands.iter().sum();
    if count <= 0.0 || days <= away {
        return 0.0;
    }
    let mut total = 0.0;
    for (k, chance) in hands.iter().enumerate() {
        total += chance * (days - ((k + 1) as f64 / rate).max(away)).max(0.0);
    }
    total / (count * (days - away))
}

/// `path_end`: the employee once the trainings left are taken, the later
/// Second Winds they deal counted (`later_hands`), with the share of the
/// working days a card is valued at them. None without trainings left or
/// later trainings to count, or when they change no stat.
pub fn path_end(e: &RulesEmployee, ctx: &Context, memo: &Memo) -> Option<Rc<PathEnd>> {
    // The later pool is priced without later trainings, in the same memo.
    if !ctx.future_training || memo.at_path_end {
        return None;
    }
    if let Some(end) = memo.path_end.get() {
        return end.clone();
    }
    let end = {
        {
            let days = working_days(e);
            if trainings_left(e) == 0.0 || days <= 0.0 {
                return None;
            }
            let hands = later_hands(e, ctx, memo);
            let count: f64 = hands.iter().sum();
            let step = path_step(e, ctx, memo);
            if step == PathStep::default() {
                return None;
            }
            let weight = path_weight(&hands, rate_of(e), days, away_days(e));
            if weight == 0.0 {
                return None;
            }
            let stops = path_stops(e, ctx, &step, &hands);
            let employee =
                path_employee_stopped(e, &step, count, stops.as_ref().and_then(|s| s.stop));
            Some(Rc::new(PathEnd {
                shift: peer_shift(e, &employee, ctx),
                employee,
                weight,
                step,
                count,
                stops,
                memo: Memo { at_path_end: true, ..Memo::default() },
            }))
        }
    };
    let _ = memo.path_end.set(end.clone());
    end
}

// --- Where the path meets a coworker ---

/// Whether `next`, an outcome of `e`, meets the coworkers as `e` does: the
/// same Production, the same Production compared on every working day (a
/// trait such as Specialist adds to it) and the same traits that compare
/// employees, so its path stops where `e`'s does (`path_room`).
pub fn compared_alike(e: &RulesEmployee, next: &RulesEmployee, ctx: &Context) -> bool {
    let compared = |x: &RulesEmployee| {
        x.traits()
            .iter()
            .filter(|t| is_peer_trait(&t.code))
            .map(|t| t.code.clone())
            .collect::<Vec<_>>()
    };
    if next.production != e.production || compared(next) != compared(e) {
        return false;
    }
    // A trait that moves it with age or tenure (Late Bloomer, Diamond in
    // the Rough) may leave today's alike and cross a coworker later.
    let at = |x: &RulesEmployee, day: f64| comparison_production(x, &ctx.situation, day);
    let days = working_days(e).ceil() as usize;
    next.traits() == e.traits() || (0..days.max(1)).all(|d| at(next, d as f64) == at(e, d as f64))
}

/// Whether a trait that compares employees' Production (Rival, Mentor) is
/// held by the employee or by a coworker the context models. The ones that
/// compare wages (Prima donna, Envious) don't stop a path on their own: a
/// Negotiation keeps the wage down as Production rises.
pub fn production_compared(e: &RulesEmployee, ctx: &Context) -> bool {
    let compares = |c: &Code| matches!(c.known(), Some(Trait::Rival | Trait::Mentor));
    let holds = |x: &RulesEmployee| x.traits().iter().any(|t| compares(&t.code));
    holds(e)
        || ctx.situation.coworker_models.iter().flat_map(|m| m.iter()).any(|c| holds(&c.employee))
}

/// The most points `path_room` looks through.
const ROOM_SCAN: f64 = 40.0;

/// How much Production later trainings can add to `e` before the next point
/// would change the comparisons (the employee's traits and the coworkers'
/// that compare employees) by more than it earns: what the standing traits
/// lose over the working life (`peer_shift`) against the point's own value
/// (`hourly_gain`), the wage following the paid Production. A later hand
/// doesn't pick a card that loses on its own, so the path stops short of
/// that point. Looked for up to `reach` points; infinite where no point
/// within it stops the path or no trait compares Production
/// (`production_compared`).
pub fn path_room(e: &RulesEmployee, ctx: &Context, reach: f64) -> f64 {
    if reach.is_nan() || reach <= 0.0 || !production_compared(e, ctx) {
        return f64::INFINITY;
    }
    let point = Card::drill(Stat::Production, 1.0);
    let unit = PathStep { production: 1.0, ..PathStep::default() };
    // `peer_shift` counts the coworkers' traits from the roster as it is,
    // which `e` may not be: each point's change is the difference of two
    // shifts from `e`, the first from `e` itself.
    let (mut below, mut shifted) = (e.clone(), peer_shift(e, e, ctx));
    // Past every coworker, no further point changes a comparison of
    // Production.
    let top = compared_coworkers(ctx).into_iter().fold(f64::NEG_INFINITY, f64::max);
    let mut n = 0.0;
    while n < reach.min(ROOM_SCAN) {
        if comparison_production(&below, &ctx.situation, 0.0) > top {
            break;
        }
        let above = path_employee(&below, &unit, 1.0);
        let shift = peer_shift(e, &above, ctx);
        let earned = hourly_gain(&below, &point, ctx).unwrap_or(0.0) * hours_left(&below);
        if earned + shift - shifted < 0.0 {
            return n;
        }
        (below, shifted) = (above, shift);
        n += 1.0;
    }
    f64::INFINITY
}

/// The Production each coworker is compared at.
fn compared_coworkers(ctx: &Context) -> Vec<f64> {
    let peers = ctx.situation.peers.iter().flat_map(|p| p.iter()).filter(|p| !p.is_self);
    peers
        .map(|p| match &p.model {
            Some(m) => comparison_production(m, &situation_of(p), 0.0),
            None => p.production,
        })
        .collect()
}

/// Where a path stops short of a comparison (`path_room`): the Production
/// its trainings add on average, and how the trainings held short of the
/// stop change the step's other stat changes and the expectation it lowers.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PathStop {
    pub gain: f64,
    pub held: PathStats,
    pub held_drop: f64,
}

/// The trainings of `step` that take a card (`hands`, each one's chance)
/// on a path `room` points short of a comparison that costs. Fewer than 4
/// points from it, a training takes the best card that doesn't pass it
/// (`PathStep::held`); further away, any card (`PathStep::rises`). Over the
/// chances of the points risen so far, so the stop comes sooner in some
/// careers than in others. None where no stop is in reach.
pub fn path_stop(step: &PathStep, hands: &[f64], room: f64) -> Option<PathStop> {
    room.is_finite().then(|| walk(step, hands, room, None).1)
}

/// `path_stop`'s walk: the chance of each number of points risen once the
/// trainings are taken (where nothing stops the path, as far as they can
/// raise it), and where it stops. With `slots`, the same chances after each
/// training.
fn walk(
    step: &PathStep,
    hands: &[f64],
    room: f64,
    mut slots: Option<&mut Vec<Vec<f64>>>,
) -> (Vec<f64>, PathStop) {
    let stopped = room.is_finite();
    let top = if stopped { room.max(0.0) as usize } else { 4 * hands.len() };
    let mut at = vec![0.0; top + 1];
    at[0] = 1.0;
    let mut stop = PathStop::default();
    for &h in hands {
        let mut next = vec![0.0; top + 1];
        for (g, &p) in at.iter().enumerate() {
            if p == 0.0 {
                continue;
            }
            let left = top - g;
            let rises = match step.held.get(left).filter(|_| stopped) {
                Some(held) => {
                    let w = p * h;
                    stop.held.responsibility +=
                        w * (held.stats.responsibility - step.responsibility);
                    stop.held.wage_expectation +=
                        w * (held.stats.wage_expectation - step.wage_expectation);
                    stop.held_drop += w * (held.drop - step.drop);
                    held.rises
                }
                None => step.rises,
            };
            let mut stay = p;
            for (k, &q) in rises.iter().enumerate() {
                let taken = p * h * q;
                // A hand of cards that all pass the stop reaches it.
                next[(g + k + 1).min(top)] += taken;
                stay -= taken;
            }
            next[g] += stay;
        }
        at = next;
        if let Some(slots) = slots.as_deref_mut() {
            slots.push(at.clone());
        }
    }
    stop.gain = at.iter().enumerate().fold(0.0, |a, (g, &p)| a + g as f64 * p);
    (at, stop)
}

/// Where a trait compares Production (`production_compared`): the chance
/// each training left takes a card, and where the path stops short of a
/// comparison (`path_stop`), if it does.
#[derive(Clone)]
pub struct PathStops {
    pub hands: Vec<f64>,
    pub stop: Option<PathStop>,
    /// How far the employee's Production can rise before a comparison
    /// costs (`path_room`), infinite where nothing stops it.
    pub room: f64,
    /// The path's average end Production.
    end: f64,
    /// What the comparisons come to over the chances of the points the
    /// path rises, less at its average end (`crossing_spread`), worked out
    /// once an outcome needs it.
    spread: std::cell::OnceCell<f64>,
    /// The comparisons worked out for it and its outcomes' paths.
    shifts: Rc<Shifts>,
}

impl PathStops {
    /// `spread` for `e`'s path of `step`, as `path_stops` made it.
    fn spread(&self, e: &RulesEmployee, ctx: &Context, step: &PathStep) -> f64 {
        *self.spread.get_or_init(|| {
            crossing_spread(e, ctx, step, &self.hands, self.room, e, self.end, &self.shifts)
        })
    }
}

/// The comparisons of Production (`production_shift`) along the paths of
/// one employee and the outcomes of their cards, each worked out once: by
/// what they read of the employee (`Shifts::key`), the Production and the
/// wage.
#[derive(Default)]
pub struct Shifts(RefCell<Vec<(Vec<Held>, Vec<ShiftAt>)>>);

/// A comparison worked out: the Production, the wage, and what it comes to.
type ShiftAt = (f64, f64, f64);

impl Shifts {
    /// What the comparisons read of `e`'s traits. One who holds Rival or
    /// Mentor has their own valued, from all of them; anyone else is only
    /// compared, by the Production their traits make (and the wage, which
    /// `get` keys on).
    fn key(e: &RulesEmployee) -> Vec<Held> {
        if e.holds(Trait::Rival) || e.holds(Trait::Mentor) {
            return e.traits().to_vec();
        }
        let compared = |h: &&Held| h.code.known().is_none_or(moves_ordinary_production);
        e.traits().iter().filter(compared).cloned().collect()
    }

    fn get(&self, key: &[Held], production: f64, wage: f64, work: impl FnOnce() -> f64) -> f64 {
        let found = self.0.borrow().iter().position(|(k, _)| k.as_slice() == key);
        if let Some(i) = found
            && let Some(&(.., v)) =
                self.0.borrow()[i].1.iter().find(|(p, w, _)| *p == production && *w == wage)
        {
            return v;
        }
        let v = work();
        let mut all = self.0.borrow_mut();
        let i = found.unwrap_or_else(|| {
            all.push((key.to_vec(), Vec::new()));
            all.len() - 1
        });
        all[i].1.push((production, wage, v));
        v
    }
}

/// `e`'s path along `hands` of `step` where a trait compares Production;
/// None where none does. The path's end is
/// `path_employee_stopped(e, step, count, stop)`.
pub fn path_stops(
    e: &RulesEmployee,
    ctx: &Context,
    step: &PathStep,
    hands: &[f64],
) -> Option<PathStops> {
    if !production_compared(e, ctx) {
        return None;
    }
    let room = path_room_of(e, ctx, step, hands);
    let stop = path_stop(step, hands, room);
    let end = path_employee_stopped(e, step, hands.iter().sum(), stop).production;
    Some(PathStops {
        hands: hands.to_vec(),
        stop,
        room,
        end,
        spread: std::cell::OnceCell::new(),
        shifts: Rc::new(Shifts::default()),
    })
}

/// How far outcome `o` of a card `e` takes now, one that meets the
/// coworkers otherwise than `e` does, can rise on `e`'s path (`stops`)
/// before a comparison costs: `e`'s room less the Production it adds to
/// the same employee, or its own.
fn outcome_room(
    e: &RulesEmployee,
    ctx: &Context,
    step: &PathStep,
    stops: &PathStops,
    o: &Outcome,
) -> f64 {
    let rise = o.next.production - e.production;
    if rise > 0.0 && o.next.traits() == e.traits() && rise <= stops.room {
        return stops.room - rise;
    }
    path_room_of(&o.next, ctx, step, &stops.hands)
}

/// Where an outcome of a card meets the coworkers on the employee's path
/// (`outcome_paths`).
#[derive(Clone, Copy)]
pub struct OutcomePath {
    /// It meets them as the employee does (`compared_alike`).
    pub alike: bool,
    /// How far its Production can rise before a comparison costs.
    pub room: f64,
    /// Where its path stops short of one (`path_stop`).
    pub stop: Option<PathStop>,
}

/// Where each outcome `outs` of a card `e` takes now meets the coworkers
/// on `e`'s path (`stops`): an outcome that meets them as `e` does where
/// `e`'s path does, any other as far as its own room (`outcome_room`).
pub fn outcome_paths(
    e: &RulesEmployee,
    ctx: &Context,
    step: &PathStep,
    stops: &PathStops,
    outs: &[Outcome],
) -> Vec<OutcomePath> {
    outs.iter()
        .map(|o| {
            if compared_alike(e, &o.next, ctx) {
                return OutcomePath { alike: true, room: stops.room, stop: stops.stop };
            }
            let room = outcome_room(e, ctx, step, stops, o);
            OutcomePath { alike: false, room, stop: path_stop(step, &stops.hands, room) }
        })
        .collect()
}

/// Where each outcome stops on the employee's path (`stops`), from where
/// it meets the coworkers (`paths`). None where neither the employee's
/// path nor any outcome's stops short of a comparison.
pub fn outcome_stops(stops: &PathStops, paths: &[OutcomePath]) -> Option<Vec<Option<PathStop>>> {
    let each: Vec<Option<PathStop>> = paths.iter().map(|p| p.stop).collect();
    (stops.stop.is_some() || each.iter().any(Option::is_some)).then_some(each)
}

/// What the comparisons of Production (`production_shift` from `e`) come
/// to along a path from `from`, day by day over the chances of the points
/// risen by then (`walk`, `room` its own stop), less what the path counts
/// them at: `from`'s Production until the trainings are taken and its
/// average end `end` after, as the path's share of the working days has it
/// (`path_weight`). The average may stop short of a coworker or pass them;
/// the careers pass them in some and not in others, and those that need
/// most of the trainings to, late. `shifts` keeps the comparisons worked
/// out.
#[allow(clippy::too_many_arguments)]
pub fn crossing_spread(
    e: &RulesEmployee,
    ctx: &Context,
    step: &PathStep,
    hands: &[f64],
    room: f64,
    from: &RulesEmployee,
    end: f64,
    shifts: &Shifts,
) -> f64 {
    let (days, away) = (working_days(e), away_days(e));
    let worked = days - away;
    if step.rises == [0.0; 4] || worked <= 0.0 {
        return 0.0;
    }
    // The comparisons change most where the employee meets a coworker:
    // with none within the trainings' reach (and the few points a Rival's
    // or a Mentor's bonus moves the Production compared), the spread is
    // left out.
    let start = from.production;
    let offset = comparison_production(from, &ctx.situation, 0.0) - start;
    let (low, high) = (start + offset - 4.0, start + offset + 4.0 * (hands.len() + 1) as f64);
    if !compared_coworkers(ctx).iter().any(|&c| c >= low && c <= high) {
        return 0.0;
    }
    // `from` moved to each Production, its wage following the paid
    // Production.
    let key = Shifts::key(from);
    let at = |production: f64| {
        let rise = PathStep { production: production - start, ..PathStep::default() };
        let moved = path_employee(from, &rise, 1.0);
        shifts.get(&key, production, wage_pp(&moved), || production_shift(e, &moved, ctx))
    };
    let mut slots = Vec::with_capacity(hands.len());
    walk(step, hands, room, Some(&mut slots));
    let shift = |g: usize| at(start + g as f64);
    // Training k is taken on day (k + 1) / rate, as `path_weight` has it;
    // the chances after it count until the next.
    let rate = rate_of(e);
    // Counted in days of work: those away add nothing.
    let day = |k: usize| ((k + 1) as f64 / rate).max(away).min(days) - away;
    let mut along = day(0) / worked * shift(0);
    for (k, chances) in slots.iter().enumerate() {
        let share =
            if k + 1 < slots.len() { day(k + 1) - day(k) } else { worked - day(k) } / worked;
        if share <= 0.0 {
            continue;
        }
        for (g, &q) in chances.iter().enumerate() {
            if q > 1e-9 {
                along += share * q * shift(g);
            }
        }
    }
    let weight = path_weight(hands, rate, days, away);
    along - (1.0 - weight) * shift(0) - weight * at(end)
}

/// What the comparisons come to along `e`'s own path (`stops`) beyond what
/// the path counts them at (`crossing_spread`).
pub fn own_spread(e: &RulesEmployee, ctx: &Context, step: &PathStep, stops: &PathStops) -> f64 {
    stops.spread(e, ctx, step)
}

/// What each outcome `outs` of a card `e` takes now adds to the comparisons
/// along its own path (`crossing_spread`: `count` trainings of `step`, as
/// far as its own stop), beyond what `e`'s own path does
/// (`PathStops::spread`); 0 for an outcome that meets the coworkers as `e`
/// does. A Study buddy's coworker takes a point as well, which the roster
/// here doesn't hold: its comparisons stay at the path's average end.
#[allow(clippy::too_many_arguments)]
pub fn outcome_spreads(
    e: &RulesEmployee,
    ctx: &Context,
    c: &Card,
    step: &PathStep,
    count: f64,
    stops: &PathStops,
    outs: &[Outcome],
    paths: &[OutcomePath],
) -> Vec<f64> {
    if c.kind == Kind::StudyBuddy {
        return vec![0.0; outs.len()];
    }
    outs.iter()
        .zip(paths)
        .map(|(o, p)| {
            if p.alike {
                return 0.0;
            }
            let end = path_outcome(o, step, count, p.stop).next.production;
            let shifts = &stops.shifts;
            crossing_spread(e, ctx, step, &stops.hands, p.room, &o.next, end, shifts)
                - stops.spread(e, ctx, step)
        })
        .collect()
}

/// The outcomes `outs` of a card `e` takes now, at the end of `e`'s path
/// (`stops`): each takes the later trainings from its own stats, as far as
/// its own stop (`outcome_stops`, `path_outcome`), from where each meets
/// the coworkers (`paths`, `outcome_paths`). None where no path stops.
pub fn stopped_ends(
    step: &PathStep,
    count: f64,
    stops: &PathStops,
    outs: &[Outcome],
    paths: &[OutcomePath],
) -> Option<Vec<Outcome>> {
    let each = outcome_stops(stops, paths)?;
    Some(outs.iter().zip(each).map(|(o, s)| path_outcome(o, step, count, s)).collect())
}

/// `path_room` for `e` along `hands` of `step`, looked for as far as the
/// trainings could raise it; infinite where no training raises Production.
fn path_room_of(e: &RulesEmployee, ctx: &Context, step: &PathStep, hands: &[f64]) -> f64 {
    if step.rises == [0.0; 4] {
        return f64::INFINITY;
    }
    path_room(e, ctx, 4.0 * hands.iter().sum::<f64>())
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
            // and +2 to a random stat, both as they are now: `card_value`
            // adds what its outcomes do to the later hands and the path's
            // share once, over the trait and the stat together.
            let pool =
                eligible_traits(&codes_of(held), ctx.situation.gender.as_deref(), &ALL_POLARITIES);
            let traits = pool.iter().fold(0.0, |a, &t| a + gained(&Code::Known(t)).unwrap_or(0.0))
                / if pool.is_empty() { 1.0 } else { pool.len() as f64 };
            let stats = Stat::ALL.iter().fold(0.0, |a, &stat| a + stat_now(e, stat, ctx)) / 3.0;
            Some(traits + stats)
        }
        _ => return None,
    })
}

/// Wild Card's +2 to `stat` as it is now: over the working life at today's
/// stats, with what it does to coworkers, no later hands or path counted.
fn stat_now(e: &RulesEmployee, stat: Stat, ctx: &Context) -> f64 {
    let drill = Card::drill(stat, CFG.wild_card_stat_gain);
    let shift = card_shift(e, &drill, ctx, None).unwrap_or(0.0);
    null_as_zero(hourly_gain(e, &drill, ctx).map(|h| h * hours_left(e))) + shift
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
    /// A given price that also prices a card in a hand dealt later:
    /// `price(card, dealt)` is its value counted from day `dealt.at` on (0
    /// now), after the trainings `dealt.added` adds to the path. Second
    /// Wind's added hands are priced with it from the day they come; with
    /// `Given`, today's hand is discounted to the days left then.
    Timed(&'a dyn Fn(&Card, Dealt) -> Result<Option<f64>, E>),
}

/// When a later hand a timed price prices (`Price::Timed`) is dealt: `at`
/// days from now, and after the trainings `added` adds to the path the
/// price counts, by training from the next (the hand's chance of each).
/// A hand a Second Wind adds comes after the ones it added before it
/// (`later_hands_from`); any other hand comes after the path's trainings
/// only.
#[derive(Clone, Copy, Default, Debug)]
pub struct Dealt<'a> {
    pub at: f64,
    pub added: &'a [f64],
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
    /// `Price::Timed`, for a hand dealt as given.
    Timed(&'a dyn Fn(&Card, Dealt) -> Result<Option<f64>, Stopped>, Dealt<'a>),
}
/// A given price failed: `price_with` holds why.
struct Stopped;

impl Quote<'_> {
    /// Whether a price is given.
    fn is_given(&self) -> bool {
        !matches!(self, Quote::Model)
    }
    /// The given price of `c`; None from the model's own.
    fn quote(&self, c: &Card) -> Result<Option<f64>, Stopped> {
        match self {
            Quote::Model => Ok(None),
            Quote::Given(f) => f(c),
            Quote::Timed(f, dealt) => f(c, *dealt),
        }
    }
    /// The price of a hand dealt `at` days from now, where the price can
    /// tell (`Price::Timed`); None where a later hand is today's,
    /// discounted.
    fn dealt_on(&self, at: f64) -> Option<Quote<'_>> {
        self.dealt_after(at, &[])
    }
    /// `dealt_on` for a hand dealt after the trainings `added` adds to the
    /// path (`Dealt`).
    fn dealt_after<'b>(&'b self, at: f64, added: &'b [f64]) -> Option<Quote<'b>> {
        match self {
            Quote::Timed(f, _) => Some(Quote::Timed(*f, Dealt { at, added })),
            _ => None,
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
    let (given, timed);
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
        Price::Timed(f) => {
            timed = |c: &Card, dealt: Dealt| {
                f(c, dealt).map_err(|why| {
                    failure.set(Some(why));
                    Stopped
                })
            };
            Quote::Timed(&timed, Dealt::default())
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
    /// The parts of its value a later day takes from in their own way.
    pub apart: Apart,
}
impl PoolCard {
    fn new(card: Card, value: f64) -> PoolCard {
        PoolCard::worth(card, Worth::worked(value))
    }
    fn worth(card: Card, Worth { value, apart }: Worth) -> PoolCard {
        PoolCard { card, value, apart }
    }
    /// The Rehab that takes away `code`, worth losing what it is worth.
    fn without(code: Code, lost: Gained, e: &RulesEmployee) -> PoolCard {
        let team = if away_days(e) > 0.0 { -lost.team } else { 0.0 };
        let worth = Worth { value: -null_as_zero(lost.value), apart: Apart { team, whole: 0.0 } };
        PoolCard::worth(Card::with_code(Kind::Rehab, code), worth)
    }
    /// What it is worth taken now.
    fn taken(&self) -> Worth {
        Worth { value: self.value, apart: self.apart }
    }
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
    SortedGroups::new(groups).best(None, k)
}

/// Groups ready for `expected_best`: the empty ones left out, each sorted,
/// and every value they hold once, in order. A hand whose groups stay the
/// same but for a card of its own (Reroll at the value being solved for)
/// sorts them once.
pub struct SortedGroups {
    sorted: Vec<Vec<f64>>,
    levels: Vec<f64>,
    single: bool,
    /// For a hand with a card of its own (`best` with `extra`), by level:
    /// the last two of the sums before that card is added (`with_extra`).
    before_extra: std::cell::OnceCell<(f64, Vec<[f64; 2]>)>,
}

impl SortedGroups {
    pub fn new(groups: &[Vec<f64>]) -> SortedGroups {
        let sorted: Vec<Vec<f64>> = groups
            .iter()
            .filter(|g| !g.is_empty())
            .map(|g| {
                let mut g = g.to_vec();
                sort_numbers(&mut g);
                g
            })
            .collect();
        let single = sorted.iter().all(|g| g.len() == 1);
        let mut levels: Vec<f64> = sorted.iter().flatten().copied().collect();
        sort_numbers(&mut levels);
        levels.dedup();
        SortedGroups { sorted, levels, single, before_extra: std::cell::OnceCell::new() }
    }

    /// The expected best of `k` cards, one from each of `k` different
    /// groups, with `extra` a group of one card after these.
    pub fn best(&self, extra: Option<f64>, k: f64) -> f64 {
        if self.single {
            if self.sorted.is_empty() && extra.is_none() {
                return 0.0;
            }
            let mut vals: Vec<f64> = self.sorted.iter().map(|g| g[0]).collect();
            vals.extend(extra);
            return expected_max(&vals, k);
        }
        if let Some(x) = extra
            && let Some(best) = self.with_extra(x, k)
        {
            return best;
        }
        self.summed(extra, k)
    }

    /// `best` of groups that aren't all single cards, level by level.
    fn summed(&self, extra: Option<f64>, k: f64) -> f64 {
        let levels = match extra {
            Some(x) => {
                let at = self.levels.partition_point(|l| l.total_cmp(&x).is_lt());
                if self.levels.get(at) == Some(&x) {
                    Cow::Borrowed(&self.levels[..])
                } else {
                    let mut levels = self.levels.clone();
                    levels.insert(at, x);
                    Cow::Owned(levels)
                }
            }
            None => Cow::Borrowed(&self.levels[..]),
        };
        let n = self.sorted.len() + usize::from(extra.is_some());
        let take = (k.max(0.0) as usize).min(n);
        let hands = choose(n as f64, take as f64);
        // P(best <= x) = e_take(F_1(x), ..., F_n(x)) / C(n, take): the
        // elementary symmetric sum over the hands of each group's CDF.
        let mut below = vec![0usize; self.sorted.len()];
        let mut previous = 0.0;
        let mut total = 0.0;
        let mut sums = vec![0.0; take + 1];
        for &x in levels.iter() {
            sums.iter_mut().for_each(|s| *s = 0.0);
            sums[0] = 1.0;
            let mut add = |f: f64| {
                for j in (1..=take).rev() {
                    sums[j] += sums[j - 1] * f;
                }
            };
            for (g, values) in self.sorted.iter().enumerate() {
                while below[g] < values.len() && values[below[g]] <= x {
                    below[g] += 1;
                }
                add(below[g] as f64 / values.len() as f64);
            }
            if let Some(v) = extra {
                add(if v <= x { 1.0 } else { 0.0 });
            }
            let p = sums[take] / hands;
            total += x * (p - previous);
            previous = p;
        }
        total
    }

    /// `best` with `extra` a card of its own, for hands that change only
    /// in that card: the groups' sums at each level are worked out once
    /// (the card is added after them, so they are the same for every
    /// value of it). None for a `k` other than the one they were worked out
    /// for.
    fn with_extra(&self, extra: f64, k: f64) -> Option<f64> {
        let n = self.sorted.len() + 1;
        let take = (k.max(0.0) as usize).min(n);
        let (at_k, before) = self.before_extra.get_or_init(|| {
            let mut below = vec![0usize; self.sorted.len()];
            let mut sums = vec![0.0; take + 1];
            let last = |sums: &[f64]| [sums[take.saturating_sub(1)], sums[take]];
            let mut before = Vec::with_capacity(self.levels.len());
            for &x in &self.levels {
                sums.iter_mut().for_each(|s| *s = 0.0);
                sums[0] = 1.0;
                for (g, values) in self.sorted.iter().enumerate() {
                    while below[g] < values.len() && values[below[g]] <= x {
                        below[g] += 1;
                    }
                    let f = below[g] as f64 / values.len() as f64;
                    for j in (1..=take).rev() {
                        sums[j] += sums[j - 1] * f;
                    }
                }
                before.push(last(&sums));
            }
            (k, before)
        });
        if at_k.to_bits() != k.to_bits() {
            return None;
        }
        let hands = choose(n as f64, take as f64);
        // Below every level no group has a card yet.
        let none = if take == 0 { [1.0, 1.0] } else { [if take == 1 { 1.0 } else { 0.0 }, 0.0] };
        let (mut previous, mut total) = (0.0, 0.0);
        let mut level = |x: f64, [low, high]: [f64; 2]| {
            let f = if extra <= x { 1.0 } else { 0.0 };
            let p = if take == 0 { high } else { high + low * f } / hands;
            total += x * (p - previous);
            previous = p;
        };
        let at = self.levels.partition_point(|l| l.total_cmp(&extra).is_lt());
        let inserted = self.levels.get(at) != Some(&extra);
        for (i, &x) in self.levels.iter().enumerate() {
            if inserted && i == at {
                level(extra, if at == 0 { none } else { before[at - 1] });
            }
            level(x, before[i]);
        }
        if inserted && at == self.levels.len() {
            level(extra, if at == 0 { none } else { before[at - 1] });
        }
        Some(total)
    }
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
    // Each Habit's value, priced once: with the later hands and the path,
    // as `card_value` prices any card. Two new habits add their two Habits'
    // values: the later hands each one changes add up (`after_pool`), and
    // pricing every pair's own would cost three times the pool.
    let mut trait_values: Vec<(Trait, f64)> = Vec::new();
    let mut gained_value = |t: Trait| -> Result<f64, Stopped> {
        if let Some(&(_, v)) = trait_values.iter().find(|&&(known, _)| known == t) {
            return Ok(v);
        }
        let v = value(&Card::with_code(Kind::Habit, Code::Known(t)))?;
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
                pool.0[rarity_index].push(PoolCard::new(card, v));
            }
        }
    }
    // By rarity index: 1 Uncommon, 2 Rare, 3 Epic, 4 Legendary.
    let negatives: Vec<&Held> = held.iter().filter(|h| is_negative(Some(&h.code))).collect();
    for h in &negatives {
        let card = Card::with_code(Kind::Rehab, h.code.clone());
        let v = value(&card)?;
        pool.0[2].push(PoolCard::new(card, v));
    }
    if negatives.len() >= 2 {
        let card = Card::new(Kind::RehabAll);
        let v = value(&card)?;
        pool.0[4].push(PoolCard::new(card, v));
    }
    let positives = eligible_traits(&codes, ctx.situation.gender.as_deref(), &[Polarity::Positive]);
    for &t in &positives {
        let v = gained_value(t)?;
        pool.0[3].push(PoolCard::new(Card::with_code(Kind::Habit, Code::Known(t)), v));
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
            pool.0[4].push(PoolCard::new(card, v));
        }
    }
    if !eligible_traits(&codes, ctx.situation.gender.as_deref(), &ALL_POLARITIES).is_empty() {
        let card = Card::new(Kind::WildCard);
        let v = value(&card)?;
        pool.0[2].push(PoolCard::new(card, v));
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
            pool.0[1].push(PoolCard::new(card, v));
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
            pool.0[1].push(PoolCard::new(card, v));
        }
    }
    // A trait or a Study buddy does as much for the coworkers a day while
    // the employee is away: only then does a later day take from that part
    // otherwise.
    let away = away_days(e) > 0.0;
    for c in pool.0.iter_mut().flatten() {
        if c.card.kind == Kind::HealthKick {
            c.apart.whole = c.value;
        } else if away {
            c.apart.team = team_part(e, &c.card, ctx, memo);
        }
    }
    let reroll = reroll_worth(&pool, training_luck(e), ctx.management, e.training_boost);
    pool.0[1].push(PoolCard::worth(Card::new(Kind::Reroll), reroll));
    Ok(pool)
}

/// What a card does for the coworkers (`Apart::team`): the part of a trait
/// that reaches them, and what a Study buddy learns.
fn team_part(e: &RulesEmployee, c: &Card, ctx: &Context, memo: &Memo) -> f64 {
    let gain = |code: &Code| gained(code, e, ctx, Some(memo)).team;
    let held = |code: &Code| {
        let held = e.traits().iter().find(|h| h.code == *code);
        held.map_or(0.0, |h| trait_value(code, e, ctx, h.arg.clone(), /* held */ true).team)
    };
    match c.kind {
        Kind::Habit | Kind::CutCorners => c.code.as_ref().map_or(0.0, gain),
        Kind::HabitPair => c.codes.iter().flat_map(|cs| cs.iter()).map(gain).sum(),
        Kind::Rehab => -c.code.as_ref().map_or(0.0, held),
        Kind::RehabAll => {
            let bad = e.traits().iter().filter(|h| is_negative(Some(&h.code)));
            -bad.map(|h| held(&h.code)).sum::<f64>()
        }
        Kind::WildCard => {
            let gender = ctx.situation.gender.as_deref();
            let traits = eligible_traits(&codes_of(e.traits()), gender, &ALL_POLARITIES);
            let all: f64 = traits.iter().map(|&t| gain(&Code::Known(t))).sum();
            all / traits.len().max(1) as f64
        }
        Kind::StudyBuddy => study_buddy_share(c, ctx),
        _ => 0.0,
    }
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
pub fn reroll_worth(pool: &Pool, luck: f64, management: f64, boosted: bool) -> Worth {
    reroll_values(pool, luck, management, boosted, [true, false])[0]
}

/// `reroll_worth` of `pool` as dealt (`[0]`), and as the last hand (`[1]`):
/// without Cram and Double down, which the game deals only where a training
/// follows. Each is worked out where `need` asks for it, 0 otherwise. Only
/// Common hands deal the two, so the last hand's other rarities are the
/// dealt hand's, worked out once for both.
pub fn reroll_values(
    pool: &Pool,
    luck: f64,
    management: f64,
    boosted: bool,
    need: [bool; 2],
) -> [Worth; 2] {
    let values = hand_values(pool, luck, management, boosted, need);
    let odds = hand_odds(luck, management, boosted);
    [0, 1].map(|i| {
        let apart =
            if need[i] { hand_apart(pool, &odds, values[i], i == 1) } else { Apart::default() };
        Worth { value: values[i], apart }
    })
}

/// The parts set apart of a hand's value `value` (`reroll_values`), a Reroll
/// in it dealing another: each card's own at its chance to be the hand's
/// best. With `last`, Cram and Double down are left out.
fn hand_apart(pool: &Pool, odds: &[f64; 5], value: f64, last: bool) -> Apart {
    if pool.0.iter().flatten().all(|c| c.apart.is_none()) {
        return Apart::default();
    }
    let k = CFG.hand_size;
    let dealt = |c: &&PoolCard| !last || !matches!(c.card.kind, Kind::Cram | Kind::DoubleDown);
    let count = |r: usize| pool.0[r].iter().filter(dealt).count() + usize::from(r == 1);
    let open: Vec<usize> = (0..5).filter(|&r| odds[r] > 0.0 && count(r) as f64 >= k).collect();
    let norm = open.iter().fold(0.0, |s, &r| s + odds[r]);
    let (mut apart, mut again) = (Apart::default(), 0.0);
    for &r in &open {
        let set_apart = pool.0[r].iter().any(|c| !c.apart.is_none());
        if !set_apart && r != 1 {
            continue;
        }
        let mut keys: Vec<u32> =
            pool.0[r].iter().filter(dealt).map(|c| hand_group(&c.card)).collect();
        let mut values: Vec<f64> = pool.0[r].iter().filter(dealt).map(|c| c.value).collect();
        if r == 1 {
            keys.push(Kind::Reroll as u32);
            values.push(value);
        }
        let groups = HandGroups::keyed(keys.into_iter());
        let chance = |i: usize| odds[r] / norm * groups.best_chance(&values, i, k);
        for (i, c) in pool.0[r].iter().filter(dealt).enumerate() {
            if !c.apart.is_none() {
                apart = apart.plus(c.apart.scaled(chance(i)));
            }
        }
        if r == 1 {
            again = chance(values.len() - 1);
        }
    }
    if again < 1.0 { apart.scaled(1.0 / (1.0 - again)) } else { apart }
}

/// `reroll_values`' values alone.
fn hand_values(
    pool: &Pool,
    luck: f64,
    management: f64,
    boosted: bool,
    need: [bool; 2],
) -> [f64; 2] {
    let cram = |c: &PoolCard| matches!(c.card.kind, Kind::Cram | Kind::DoubleDown);
    let mut out = [0.0; 2];
    let mut need = need;
    if need[1] && pool.0[1..].iter().flatten().any(cram) {
        let only = [true, false];
        out[1] = hand_values(&without_crams(pool), luck, management, boosted, only)[0];
        need[1] = false;
    }
    let hands = Hands {
        odds: hand_odds(luck, management, boosted),
        groups: std::array::from_fn(|r| pool.groups(r)),
        best: Default::default(),
        uncommon: Default::default(),
    };
    let common = &hands.groups[0];
    if !need[1] || !pool.0[0].iter().any(cram) {
        // No Cram or Double down in Common: the last hand is the one dealt.
        let v = if need.contains(&true) { hands.value(common, None) } else { 0.0 };
        for i in 0..2 {
            if need[i] {
                out[i] = v;
            }
        }
        return out;
    }
    // The Common hands without the two, in the order they are listed.
    let kinds: Vec<bool> = {
        let mut keys: Vec<u32> = Vec::new();
        let mut kinds = Vec::new();
        for c in &pool.0[0] {
            let key = hand_group(&c.card);
            if !keys.contains(&key) {
                keys.push(key);
                kinds.push(cram(c));
            }
        }
        kinds
    };
    let last: Vec<Vec<f64>> =
        common.iter().zip(&kinds).filter(|(_, c)| !**c).map(|(g, _)| g.clone()).collect();
    let best = match need {
        [true, true] => best_pair(common, &kinds, CFG.hand_size),
        _ => [None, None],
    };
    if need[0] {
        out[0] = hands.value(common, best[0]);
    }
    out[1] = hands.value(&last, best[1]);
    out
}

/// `expected_best` of `groups` (`[0]`) and of those not `left_out` (`[1]`),
/// in one pass over their values: each as `expected_best` works it out on
/// its own, to the bit. None where either deals no group of two or more
/// cards, or the second deals none at all: `expected_best` takes another
/// way there.
fn best_pair(groups: &[Vec<f64>], left_out: &[bool], k: f64) -> [Option<f64>; 2] {
    let sorted: Vec<(Vec<f64>, bool)> = groups
        .iter()
        .zip(left_out)
        .filter(|(g, _)| !g.is_empty())
        .map(|(g, &out)| {
            let mut g = g.to_vec();
            sort_numbers(&mut g);
            (g, out)
        })
        .collect();
    let single = |all: bool| sorted.iter().filter(|g| all || !g.1).all(|g| g.0.len() == 1);
    let n = [sorted.len(), sorted.iter().filter(|g| !g.1).count()];
    if single(true) || single(false) || n[1] == 0 {
        return [None, None];
    }
    let mut levels: Vec<f64> = sorted.iter().flat_map(|g| g.0.iter()).copied().collect();
    sort_numbers(&mut levels);
    levels.dedup();
    let take = n.map(|n| (k.max(0.0) as usize).min(n));
    let hands = [0, 1].map(|i| choose(n[i] as f64, take[i] as f64));
    let mut below = vec![0usize; sorted.len()];
    let (mut previous, mut total) = ([0.0; 2], [0.0; 2]);
    let mut sums = take.map(|t| vec![0.0; t + 1]);
    for &x in &levels {
        for s in sums.iter_mut() {
            s.iter_mut().for_each(|v| *v = 0.0);
            s[0] = 1.0;
        }
        for (g, (values, out)) in sorted.iter().enumerate() {
            while below[g] < values.len() && values[below[g]] <= x {
                below[g] += 1;
            }
            let f = below[g] as f64 / values.len() as f64;
            for i in 0..2 {
                if i == 1 && *out {
                    continue;
                }
                for j in (1..=take[i]).rev() {
                    sums[i][j] += sums[i][j - 1] * f;
                }
            }
        }
        for i in 0..2 {
            let p = sums[i][take[i]] / hands[i];
            total[i] += x * (p - previous[i]);
            previous[i] = p;
        }
    }
    total.map(Some)
}

/// A pool's hands by rarity (`Pool::groups`), and what `Hands::value`
/// works out for the rarities other than Common, kept for another Common.
struct Hands {
    odds: [f64; 5],
    groups: [Vec<Vec<f64>>; 5],
    best: [std::cell::OnceCell<f64>; 5],
    uncommon: std::cell::OnceCell<SortedGroups>,
}

impl Hands {
    /// Reroll's value with `common` the Common hands: on each interval
    /// between Uncommon card values, E[new hand] = a + bR; hands holding
    /// Reroll take max(R, best of the rest). `common_best`, where given, is
    /// `expected_best` of `common`.
    fn value(&self, common: &[Vec<f64>], common_best: Option<f64>) -> f64 {
        let groups = |r: usize| if r == 0 { common } else { &self.groups[r][..] };
        let cards = |r: usize| groups(r).iter().map(Vec::len).sum::<usize>();
        let odds = &self.odds;
        let k = CFG.hand_size;
        let open: Vec<usize> =
            (0..5).filter(|&r| (cards(r) + usize::from(r == 1)) as f64 >= k).collect();
        let norm = open.iter().fold(0.0, |s, &r| s + odds[r]);
        if norm == 0.0 {
            return 0.0;
        }
        if open.iter().any(|&r| groups(r).iter().any(|g| g.len() > 1)) {
            let best = |r: usize| match r {
                0 => common_best.unwrap_or_else(|| expected_best(common, k)),
                _ => *self.best[r].get_or_init(|| expected_best(&self.groups[r], k)),
            };
            return self.grouped(&open, norm, best);
        }
        let values = |r: usize| groups(r).iter().flatten().copied().collect::<Vec<f64>>();
        let p = if open.contains(&1) { odds[1] / norm } else { 0.0 };
        let mut vals = values(1);
        sort_numbers(&mut vals);
        let n = (vals.len() + 1) as f64;
        let mut a = open
            .iter()
            .filter(|&&r| r != 1)
            .fold(0.0, |s, &r| s + odds[r] / norm * expected_max(&values(r), k))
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

    /// Reroll's value when a hand deals groups (`expected_best`, of rarity
    /// r `best(r)`): the value R of a new hand, in which a hand holding
    /// Reroll is worth its best other card or R.
    fn grouped(&self, open: &[usize], norm: f64, best: impl Fn(usize) -> f64) -> f64 {
        let k = CFG.hand_size;
        let odds = &self.odds;
        let others =
            open.iter().filter(|&&r| r != 1).fold(0.0, |s, &r| s + odds[r] / norm * best(r));
        if !open.contains(&1) {
            return others;
        }
        let p = odds[1] / norm;
        let groups = self.uncommon.get_or_init(|| SortedGroups::new(&self.groups[1]));
        let step = |value: f64| others + p * groups.best(Some(value), k) - value;
        // R - (others + p E[best]) is piecewise linear and increasing (a
        // slope of 1 less p times the chance Reroll is the best card), so
        // secant steps from 0 land on its root in a few tries.
        let tolerance = |v: f64| 1e-12 * v.abs().max(1.0);
        let (mut x0, mut g0) = (0.0, step(0.0));
        let mut value = x0 + g0;
        if g0.abs() > tolerance(x0) {
            let mut x1 = value;
            for _ in 0..100 {
                let g1 = step(x1);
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
    /// The parts of the value a later day takes from in their own way.
    pub apart: Apart,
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
impl Outlook {
    pub fn worth(&self) -> Worth {
        Worth { value: self.value, apart: self.apart }
    }
}
impl Serialize for Outlook {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut m = s.serialize_struct("Outlook", 4)?;
        m.serialize_field("value", &self.value)?;
        m.serialize_field("team", &self.apart.team)?;
        m.serialize_field("whole", &self.apart.whole)?;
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
    let mut apart = Apart::default();
    for (&r, row) in open.iter().zip(&rarities) {
        let cards = &pool.0[r];
        if cards.iter().all(|c| c.apart.is_none()) {
            continue;
        }
        let groups = HandGroups::of(cards);
        let values: Vec<f64> = cards.iter().map(|c| c.value).collect();
        for (i, c) in cards.iter().enumerate().filter(|(_, c)| !c.apart.is_none()) {
            let chance = row.probability * groups.best_chance(&values, i, CFG.hand_size);
            apart = apart.plus(c.apart.scaled(chance));
        }
    }
    let value = rarities.iter().fold(0.0, |a, x| a + x.probability * x.value);
    Ok(Outlook { value, apart, rarities })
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
/// energy earns elsewhere (`alternative`), each worth `training` were it
/// taken now (the model's own next training when None).
pub fn potential_value(
    e: &RulesEmployee,
    ctx: &Context,
    potential: f64,
    alternative: f64,
    training: Option<Worth>,
    memo: &Memo,
) -> f64 {
    let days = working_days(e);
    if days == 0.0 || potential == 0.0 {
        return 0.0;
    }
    let per_training = match training {
        Some(v) => v,
        None => model_only(training_outlook(e, ctx, &Price::Model, 1.0, memo)).worth(),
    };
    let mut total = 0.0;
    let mut k = 0.0;
    while k < potential {
        total += (per_training.on(e, k / e.trainings_per_day) - alternative).max(0.0);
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

    // The dealt hand and the last one in one pass, each to the bit of its
    // own `expected_best`.
    #[test]
    fn a_pair_of_expected_bests_is_each_to_the_bit() {
        let groups =
            vec![vec![3.0, 1.0, 2.0], vec![5.0], vec![4.0, -1.0], vec![2.5, 0.5, 7.0], vec![6.0]];
        let out = [false, true, false, true, false];
        let kept: Vec<Vec<f64>> =
            groups.iter().zip(out).filter(|(_, o)| !o).map(|(g, _)| g.clone()).collect();
        let [all, last] = best_pair(&groups, &out, 3.0);
        assert_eq!(all, Some(expected_best(&groups, 3.0)));
        assert_eq!(last, Some(expected_best(&kept, 3.0)));
    }

    // A hand with a card of its own, worked out from the groups' sums kept
    // once, is to the bit what working every level out again gives: the
    // card below, between, at and above the groups' values, -0 beside 0,
    // hands of 1 to 4 cards.
    #[test]
    fn a_card_of_its_own_is_to_the_bit_with_the_sums_kept() {
        let groups =
            vec![vec![3.0, 1.0, 2.0], vec![5.0], vec![-0.0, 4.0, -1.0], vec![2.5, 0.0, 7.0]];
        for k in [1.0, 2.0, 3.0, 4.0, 5.0] {
            let sorted = SortedGroups::new(&groups);
            for extra in [-2.0, -1.0, -0.0, 0.0, 0.5, 2.0, 2.25, 4.0, 7.0, 9.0] {
                let kept = sorted.with_extra(extra, k).unwrap();
                assert_eq!(kept.to_bits(), sorted.summed(Some(extra), k).to_bits(), "{k} {extra}");
            }
            assert_eq!(sorted.with_extra(1.0, k + 1.0), None);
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

    /// An employee at Production 4 with 20 days to work, holding `traits`,
    /// beside one coworker at Production 8.
    fn below_eight(traits: &[Trait]) -> (RulesEmployee, Context) {
        let held = |&t: &Trait| Held { code: Code::Known(t), arg: None };
        let e = RulesEmployee {
            production: 4.0,
            age: CFG.retire_age - 20.0,
            traits: Some(traits.iter().map(held).collect()),
            ..RulesEmployee::default()
        };
        let peer = Peer {
            production: 8.0,
            wage_pp: None,
            model: None,
            situation: None,
            is_self: false,
            female: None,
        };
        let situation =
            Situation { coworkers: 1.0, peers: Some(Rc::from([peer])), ..Situation::default() };
        (e, Context { situation: Rc::new(situation), ..Context::default() })
    }

    // A Rival at 4 beside a coworker at 8 keeps +3 while someone is
    // stronger: reaching 8 turns it into -1, which a point doesn't pay for,
    // so the path stops 3 points up. It doesn't stop where 8 is out of
    // reach, past the coworker, or where no trait compares.
    #[test]
    fn the_path_stops_short_of_a_comparison_that_costs() {
        let (rival, ctx) = below_eight(&[Trait::Rival]);
        assert!(hourly_gain(&rival, &Card::drill(Stat::Production, 1.0), &ctx).unwrap() > 0.0);
        assert_eq!(path_room(&rival, &ctx, 10.0), 3.0);
        assert_eq!(path_room(&rival, &ctx, 3.0), f64::INFINITY);
        let at_seven = RulesEmployee { production: 7.0, ..rival.clone() };
        assert_eq!(path_room(&at_seven, &ctx, 10.0), 0.0);
        let at_nine = RulesEmployee { production: 9.0, ..rival.clone() };
        assert_eq!(path_room(&at_nine, &ctx, 10.0), f64::INFINITY);
        // An outcome that leaves Production and the comparing traits alone
        // stops where the employee does.
        let happier = RulesEmployee { responsibility: rival.responsibility + 1.0, ..rival.clone() };
        assert!(compared_alike(&rival, &happier, &ctx));
        assert!(!compared_alike(&rival, &at_seven, &ctx));
        let (plain, ctx) = below_eight(&[]);
        assert!(!compared_alike(&rival, &plain, &ctx));
        assert!(!production_compared(&plain, &ctx));
        assert_eq!(path_room(&plain, &ctx, 10.0), f64::INFINITY);
        let (envious, ctx) = below_eight(&[Trait::Envious]);
        assert!(!production_compared(&envious, &ctx));
    }

    // Specialist on the company's good adds 3 to the Production the
    // comparisons count: at 4 the Rival compares as 7, with no room left
    // below the coworker at 8, so its path stops elsewhere. A trait that
    // adds none (Quick study) meets the coworker as before.
    #[test]
    fn a_trait_that_adds_compared_production_stops_its_own_path() {
        let (rival, ctx) = below_eight(&[Trait::Rival]);
        let mut good = (*ctx.situation).clone();
        good.product = Some(Rc::from("steel"));
        let ctx = Context { situation: Rc::new(good), ..ctx };
        let gained = |t: Trait, arg: Option<&str>| {
            let mut traits = rival.traits().to_vec();
            traits.push(Held { code: Code::Known(t), arg: arg.map(Rc::from) });
            RulesEmployee { traits: Some(traits.into()), ..rival.clone() }
        };
        let specialist = gained(Trait::Specialist, Some("steel"));
        assert_eq!(comparison_production(&specialist, &ctx.situation, 0.0), 7.0);
        assert!(!compared_alike(&rival, &specialist, &ctx));
        assert_eq!(path_room(&specialist, &ctx, 10.0), 0.0);
        assert!(compared_alike(&rival, &gained(Trait::QuickStudy, None), &ctx));
    }

    // Late Bloomer adds 2 Production from 50: at 49 it adds none today, so
    // the Production compared is the same on the day the card is taken, but
    // it takes the Rival at 4 to 6 from the next day on. Its path meets the
    // coworker its own way; Quick study's still meets them as before.
    #[test]
    fn a_trait_that_moves_the_compared_production_later_is_not_alike() {
        let (rival, ctx) = below_eight(&[Trait::Rival]);
        let rival = RulesEmployee { age: 49.0, ..rival };
        let gained = |t: Trait| {
            let mut traits = rival.traits().to_vec();
            traits.push(Held { code: Code::Known(t), arg: None });
            RulesEmployee { traits: Some(traits.into()), ..rival.clone() }
        };
        let bloomer = gained(Trait::LateBloomer);
        let at = |x: &RulesEmployee, day| comparison_production(x, &ctx.situation, day);
        assert_eq!(at(&bloomer, 0.0), at(&rival, 0.0));
        assert_eq!(at(&bloomer, 1.0), 6.0);
        assert!(!compared_alike(&rival, &bloomer, &ctx));
        assert!(compared_alike(&rival, &gained(Trait::QuickStudy), &ctx));
    }

    // Diamond in the Rough rolls its stat: after 25 days in the company the
    // Production roll adds 2, taking a Rival at 7 past the coworker at 8,
    // and the other two rolls leave the comparisons as they are. The card
    // moves them by a third of the Production roll's change, not by all of
    // it.
    #[test]
    fn a_rolled_stat_moves_the_comparisons_at_its_chance() {
        let (rival, ctx) = below_eight(&[Trait::Rival]);
        let rival = RulesEmployee { production: 7.0, ..rival };
        let ctx = Context {
            situation: Rc::new(Situation { tenure_days: 25.0, ..(*ctx.situation).clone() }),
            ..ctx
        };
        let diamond =
            Card { code: Some(Code::Known(Trait::DiamondInTheRough)), ..Card::new(Kind::Habit) };
        let rolled = |arg: &str| {
            let mut traits = rival.traits().to_vec();
            traits.push(Held {
                code: Code::Known(Trait::DiamondInTheRough),
                arg: Some(Rc::from(arg)),
            });
            peer_shift(
                &rival,
                &RulesEmployee { traits: Some(traits.into()), ..rival.clone() },
                &ctx,
            )
        };
        let production = rolled("production");
        assert!(production < -1.0, "the Production roll's change {production}");
        assert_eq!(rolled("responsibility"), 0.0);
        assert_eq!(rolled("luck"), 0.0);
        let shift = card_shift(&rival, &diamond, &ctx, None).unwrap();
        assert!((shift - production / 3.0).abs() < 1e-9, "{shift} against {production}");
    }

    // The comparisons are shared between employees whose traits make the
    // same Production (`Shifts::key`): a trait that moves it has to be
    // listed. Over a spread of situations, ages and arguments, every listed
    // trait moves it somewhere and no other trait does.
    fn value_of(t: Trait, e: &RulesEmployee, ctx: &Context) -> f64 {
        trait_value(&Code::Known(t), e, ctx, None, e.holds(t)).value.unwrap()
    }
    /// A coworker at `production` who works `days` more.
    fn leaving(production: f64, days: f64, female: Option<bool>) -> Peer {
        let model = RulesEmployee { production, retire_in_days: Some(days), ..Default::default() };
        Peer {
            production: 0.0,
            wage_pp: None,
            model: Some(Rc::new(model)),
            situation: None,
            is_self: false,
            female,
        }
    }

    // Handy's +40% output needs a tool and Improviser's +25% none: the held
    // tool counts until its hours run out, its last part day included.
    #[test]
    fn handy_and_improviser_read_the_held_tool_until_it_runs_out() {
        let e = RulesEmployee { age: CFG.retire_age - 20.0, ..RulesEmployee::default() };
        let tooled = |hours: Option<f64>| Context {
            situation: Rc::new(Situation {
                has_tool: true,
                tool_hours: hours,
                ..Situation::default()
            }),
            ..Context::default()
        };
        let day = points_per_hour(&e) * 24.0;
        close(value_of(Trait::Handy, &e, &tooled(None)), 0.40 * day * 20.0);
        close(value_of(Trait::Improviser, &e, &tooled(None)), 0.0);
        let ends = tooled(Some(5.5 * 24.0));
        close(value_of(Trait::Handy, &e, &ends), 0.40 * day * 5.5);
        close(value_of(Trait::Improviser, &e, &ends), 0.25 * day * 14.5);
    }

    // Talks to Machines and Loner work only alone, and keep the company's
    // other seats empty for it: each day they work they are charged what
    // those seats earn (`alone_cost`), and a day the seats earn more is
    // worth nothing, the seats filled instead. With two coworkers retiring
    // on days 5 and 12, that is the last 8 of 20 days; other traits are
    // not charged. Where the seats are kept filled, they never work.
    #[test]
    fn lone_traits_are_charged_the_seats_they_keep_empty() {
        let e = RulesEmployee { age: CFG.retire_age - 20.0, ..RulesEmployee::default() };
        let ctx = |alone_cost: Option<f64>| Context {
            alone_cost,
            situation: Rc::new(Situation {
                engine_daily_prod: 100.0,
                coworkers: 2.0,
                peers: Some(Rc::from([leaving(4.0, 5.0, None), leaving(4.0, 12.0, None)])),
                ..Situation::default()
            }),
            ..Context::default()
        };
        for t in [Trait::TalksToMachines, Trait::Loner] {
            let free = value_of(t, &e, &ctx(None));
            assert!(free > 0.0, "{}", t as usize);
            let day = free / 8.0;
            close(value_of(t, &e, &ctx(Some(day / 4.0))), free - 2.0 * day);
            close(value_of(t, &e, &ctx(Some(day * 2.0))), 0.0);
            close(value_of(t, &e, &ctx(Some(f64::INFINITY))), 0.0);
            // With the seats kept filled, as a retiree's seat is taken again.
            close(value_of(t, &e, &Context { seats_filled: true, ..ctx(None) }), 0.0);
        }
        close(
            value_of(Trait::Sociable, &e, &ctx(Some(f64::INFINITY))),
            value_of(Trait::Sociable, &e, &ctx(None)),
        );
    }

    // The team hands tools on: a spare when the held one runs out, a
    // retiring coworker's. Handy and Improviser read the tools the line
    // holds, whatever is held today.
    #[test]
    fn handy_and_improviser_read_the_tools_handed_on() {
        let e = RulesEmployee { age: CFG.retire_age - 20.0, ..RulesEmployee::default() };
        let line = |stretches: &[crate::model::ToolStretch]| Context {
            situation: Rc::new(Situation {
                has_tool: false,
                tool_line: Some(stretches.into()),
                ..Situation::default()
            }),
            ..Context::default()
        };
        let day = points_per_hour(&e) * 24.0;
        let given = line(&[crate::model::ToolStretch(5.0 * 24.0, 12.5 * 24.0, 20.0)]);
        close(value_of(Trait::Handy, &e, &given), 0.40 * day * 7.5);
        close(value_of(Trait::Improviser, &e, &given), 0.25 * day * 12.5);
        let after = line(&[
            crate::model::ToolStretch(0.0, 3.0 * 24.0, 10.0),
            crate::model::ToolStretch(3.0 * 24.0, 30.0 * 24.0, 20.0),
        ]);
        close(value_of(Trait::Handy, &e, &after), 0.40 * day * 20.0);
        close(value_of(Trait::Improviser, &e, &after), 0.0);
    }

    // The bonus over the working life counts each tool the line holds for
    // its hours, against today's (which holds the equipped tool), and a
    // held Handy's points with any tool or an Improviser's without one.
    #[test]
    fn the_bonus_counts_each_tool_handed_on() {
        use crate::model::{ProductionEvent, ToolStretch};
        let e = RulesEmployee {
            age: CFG.retire_age - 20.0,
            bonus: 0.30,
            specialization: CFG.specialization_max,
            ..RulesEmployee::default()
        };
        let with = |events: Vec<ProductionEvent>| {
            career_bonus(&RulesEmployee { tool_events: events.into(), ..e.clone() }, 1.0)
        };
        // A +10% tool for 2 days, nothing for 3, then a +20% one for 5.
        let line = [ToolStretch(0.0, 48.0, 10.0), ToolStretch(120.0, 240.0, 20.0)];
        close(
            with(tool_events(Some(10.0), &line, 0.0, 0.0)),
            0.20 + (10.0 * 2.0 + 20.0 * 5.0) / 2000.0,
        );
        // No tool today: one handed on from day 5.
        close(with(tool_events(None, &line[1..], 0.0, 0.0)), 0.30 + 20.0 * 5.0 / 2000.0);
        // A held Handy's 40 points come and go with the tools.
        close(
            with(tool_events(Some(10.0), &line, 40.0, 0.0)),
            0.30 - 0.50 + (50.0 * 2.0 + 60.0 * 5.0) / 2000.0,
        );
        // A held Improviser's 25 points while no tool is held.
        close(
            with(tool_events(Some(10.0), &line, 0.0, 25.0)),
            0.30 - 0.10 + (10.0 * 2.0 + 20.0 * 5.0 + 25.0 * 13.0) / 2000.0,
        );
        // The equipped tool alone gives the one event it always gave.
        let alone = tool_events(Some(10.0), &line[..1], 0.0, 0.0);
        assert!(alone == [ProductionEvent { delta: 10.0, hours_left: 48.0 }]);
    }

    // Girl Power adds 15% output a woman among the coworkers (at most 30%),
    // Band of Brothers a man: each only while they still work.
    #[test]
    fn gender_traits_count_the_coworkers_still_working() {
        let e = RulesEmployee { age: CFG.retire_age - 20.0, ..RulesEmployee::default() };
        let peers = [leaving(8.0, 3.0, Some(true)), leaving(8.0, 8.0, Some(true))];
        let situation = Situation {
            coworkers: 3.0,
            female_coworkers: 2.0,
            peers: Some(Rc::from([
                peers[0].clone(),
                peers[1].clone(),
                leaving(8.0, 4.0, Some(false)),
            ])),
            ..Situation::default()
        };
        let ctx = Context { situation: Rc::new(situation), ..Context::default() };
        let day = points_per_hour(&e) * 24.0;
        close(value_of(Trait::GirlPower, &e, &ctx), day * (0.30 * 3.0 + 0.15 * 5.0));
        close(value_of(Trait::BandOfBrothers, &e, &ctx), day * 0.15 * 4.0);
    }

    // Foreman's +9 happiness raises each coworker's output before bonuses
    // by 9%, while they work: neither their bonus nor the holder's scales it.
    #[test]
    fn a_team_happiness_raises_each_coworkers_own_points() {
        let e =
            RulesEmployee { age: CFG.retire_age - 20.0, bonus: 0.1, ..RulesEmployee::default() };
        let situation = Situation {
            coworkers: 2.0,
            coworker_happiness: Some(50.0),
            peers: Some(Rc::from([leaving(8.0, 20.0, None), leaving(12.0, 5.0, None)])),
            ..Situation::default()
        };
        // Their output at a bonus of 100%, the mean of 2 and 3 points doubled.
        let ctx = Context {
            coworker_output: Some(5.0),
            situation: Rc::new(situation),
            ..Context::default()
        };
        let points = 8.0 / 4.0 * 20.0 + 12.0 / 4.0 * 5.0;
        close(value_of(Trait::Foreman, &e, &ctx), 0.09 * 24.0 * points);
    }

    /// 10 days left, 8 Production at a bonus of 50% and no wage, back in
    /// `away_hours`.
    fn back_in(away_hours: f64) -> RulesEmployee {
        RulesEmployee {
            production: 8.0,
            retire_in_days: Some(10.0),
            wage_expectation: 0.0,
            bonus: 0.5,
            potential_left: 0.0,
            away_hours,
            ..RulesEmployee::default()
        }
    }

    // 10 days left and away for 24 hours: 216 hours to earn in, not 240.
    #[test]
    fn a_card_counts_only_the_hours_worked() {
        let point = Card::drill(Stat::Production, 1.0);
        let value = |e: &RulesEmployee, c: &Card| {
            card_value(e, c, &Context::default(), 1.0, &Memo::default()).unwrap()
        };
        for (away, hours) in [(0.0, 240.0), (6.0, 234.0), (24.0, 216.0), (239.0, 1.0)] {
            close(value(&back_in(away), &point), 1.5 / 4.0 * hours);
            close(value_of(Trait::OldFriends, &back_in(away), &Context::default()), 0.0);
            // +20% of 2 points an hour, after 30 days in the company.
            let long = Situation { tenure_days: 30.0, ..Situation::default() };
            let ctx = Context { situation: Rc::new(long), ..Context::default() };
            close(value_of(Trait::Veteran, &back_in(away), &ctx), 0.2 * 2.0 * hours);
        }
        // Away past their last day: nothing, and not less.
        for away in [240.0, 300.0] {
            assert_eq!(value(&back_in(away), &point), 0.0);
            assert_eq!(value_of(Trait::Patriot, &back_in(away), &at_home()), 0.0);
            assert_eq!(share_left(&back_in(away), 1.0), 0.0);
        }
        // A Health kick adds a day at 2 points an hour and +50%, of which
        // someone away for 6 hours past their last day misses 6 hours.
        let kick = Card { delta: 1.0, ..Card::new(Kind::HealthKick) };
        for (away, hours) in [(0.0, 24.0), (24.0, 24.0), (246.0, 18.0), (270.0, 0.0)] {
            close(value(&back_in(away), &kick), 3.0 * hours);
        }
    }
    fn at_home() -> Context {
        let situation = Situation { home_core: Some(true), ..Situation::default() };
        Context { situation: Rc::new(situation), ..Context::default() }
    }

    // What a trait does for the coworkers goes on while its holder is away:
    // Foreman whole, Comic without its own -1 Production, and Mentor's +2 to
    // a weaker coworker without its own -1.
    #[test]
    fn a_trait_still_reaches_the_coworkers_while_its_holder_is_away() {
        let ctx = |production: f64| Context {
            situation: Rc::new(Situation {
                coworkers: 1.0,
                coworker_happiness: Some(50.0),
                peers: Some(Rc::from([leaving(production, 20.0, None)])),
                ..Situation::default()
            }),
            ..Context::default()
        };
        let points = 4.0 / 4.0;
        for (away, hours) in [(0.0, 240.0), (24.0, 216.0), (30.0, 210.0), (300.0, 0.0)] {
            let e = back_in(away);
            close(value_of(Trait::Foreman, &e, &ctx(4.0)), 0.09 * points * 240.0);
            let own = 1.5 / 4.0 * hours;
            close(value_of(Trait::Comic, &e, &ctx(4.0)), 0.10 * points * 240.0 - own);
            let bonus = 1.0 + career_bonus(&e, 1.0);
            let mentor = (2.0 * 240.0 - hours) / 4.0 * bonus;
            close(value_of(Trait::Mentor, &e, &ctx(4.0)), mentor);
        }
    }

    // Nothing a trait does for a coworker counts while they are away: two at
    // 4 Production, one back after 36 hours, so 240 and 204 hours of theirs.
    #[test]
    fn a_trait_does_nothing_for_a_coworker_who_is_away() {
        let absent = |mut p: Peer| {
            let model = p.model.as_deref().unwrap().clone();
            p.model = Some(Rc::new(RulesEmployee { away_hours: 36.0, ..model }));
            p
        };
        let ctx = |second: Peer| Context {
            toolbox_value: 100.0,
            situation: Rc::new(Situation {
                coworkers: 2.0,
                coworker_happiness: Some(50.0),
                peers: Some(Rc::from([leaving(4.0, 20.0, None), second])),
                ..Situation::default()
            }),
            ..Context::default()
        };
        let (e, there) = (back_in(0.0), leaving(4.0, 20.0, None));
        let (all, less) = (ctx(there.clone()), ctx(absent(there)));
        close(value_of(Trait::Foreman, &e, &less), 0.09 * (240.0 + 204.0));
        let charm = value_of(Trait::LuckyCharm, &e, &less);
        close(charm, value_of(Trait::LuckyCharm, &e, &all) * 444.0 / 480.0);
        // Mentor: +2 for each of them, and its own -1 all along.
        let bonus = 1.0 + career_bonus(&e, 1.0);
        close(value_of(Trait::Mentor, &e, &less), (2.0 * 444.0 - 240.0) / 4.0 * bonus);
        // They count as a coworker all along: Sociable's +25% for each.
        close(value_of(Trait::Sociable, &e, &less), value_of(Trait::Sociable, &e, &all));
    }

    // An event counts for the hours worked while it lasts, a tool from its
    // holder's return, and specialization for the days the absence leaves.
    #[test]
    fn the_average_bonus_is_over_the_hours_worked() {
        let with = |away: f64, hours_left: f64| {
            let events = Rc::new([crate::model::ProductionEvent { delta: 30.0, hours_left }]);
            career_bonus(&RulesEmployee { events, ..back_in(away) }, 1.0)
        };
        // Today's 50% holds the event's 30.
        close(with(0.0, 24.0), 0.20 + 0.30 * 24.0 / 240.0);
        for hours in [1.0, 20.0, 24.0] {
            close(with(24.0, hours), 0.20);
        }
        close(with(24.0, 78.0), 0.20 + 0.30 * 54.0 / 216.0);
        // 18 points saved, 3 days left: +0, +1 and +2, the first day away.
        let e = RulesEmployee { specialization: 18.0, retire_in_days: Some(3.0), ..back_in(24.0) };
        close(career_bonus(&e, 1.0), 0.5 + 0.03 / 2.0);
        // Back in the middle of the second: +1 for half a day, +2 for one.
        close(
            career_bonus(&RulesEmployee { away_hours: 36.0, ..e.clone() }, 1.0),
            0.5 + 0.025 / 1.5,
        );
        // With a day of it missed: +0 and +1, or +0 and +2 at twice the rate.
        let missed = RulesEmployee { away_hours: 36.0, missed_days: 1.0, ..e.clone() };
        close(career_bonus(&missed, 1.0), 0.5 + 0.01 / 1.5);
        close(career_bonus(&missed, 2.0), 0.5 + 0.02 / 1.5);
        // Back after 12 hours with today's day still to come: +1, then the
        // last 2 points of room.
        let today = RulesEmployee { away_hours: 12.0, missed_days: -1.0, ..e };
        close(career_bonus(&today, 1.0), 0.5 + (0.01 * 0.5 + 0.02 * 2.0) / 2.5);
    }

    // Handy's +40% on 2 points an hour while a tool with 48 hours left
    // lasts: the same 48 hours, worked from the return, whether the tool's
    // hours or the hours of the clock it is held over say so.
    #[test]
    fn a_held_tool_wears_from_the_return() {
        let tooled = |situation: Situation| Context {
            situation: Rc::new(Situation { has_tool: true, ..situation }),
            ..Context::default()
        };
        for away in [0.0, 6.0, 24.0, 30.0] {
            let e = back_in(away);
            let hours = Situation { tool_hours: Some(48.0), ..Situation::default() };
            close(value_of(Trait::Handy, &e, &tooled(hours)), 0.4 * 2.0 * 48.0);
            let line = Rc::from([crate::model::ToolStretch(0.0, away + 48.0, 10.0)]);
            let line = Situation { tool_line: Some(line), ..Situation::default() };
            close(value_of(Trait::Handy, &e, &tooled(line)), 0.4 * 2.0 * 48.0);
        }
    }

    // A hand dealt before the return is worth what one dealt now is; one
    // after it, its share of the hours worked.
    #[test]
    fn a_later_hand_loses_only_hours_worked() {
        for (away, at, share) in [
            (0.0, 1.0, 9.0 / 10.0),
            (24.0, 0.5, 1.0),
            (24.0, 1.0, 1.0),
            (24.0, 4.0, 6.0 / 9.0),
            (36.0, 2.0, 8.0 / 8.5),
            (24.0, 11.0, 0.0),
        ] {
            close(share_left(&back_in(away), at), share);
        }
        // Trainings on days 1 and 3 of the 9 worked days, from day 1.
        close(path_weight(&[1.0, 0.0, 1.0], 1.0, 10.0, 1.0), (9.0 + 7.0) / 18.0);
    }

    // Patriot adds 2 Production and 10 happiness, and happiness raises
    // every point of output, the 2 included. Held, both are in today's
    // figures, and the trait is worth the same.
    #[test]
    fn a_traits_own_happiness_scales_its_own_production() {
        let e = RulesEmployee {
            production: 8.0,
            age: CFG.retire_age - 20.0,
            wage_expectation: 0.0,
            bonus: 0.2,
            ..RulesEmployee::default()
        };
        let ctx = Context::default();
        let gained = (10.0 / 4.0 * (1.0 + 0.2 + 0.1) - 8.0 / 4.0 * (1.0 + 0.2)) * 24.0 * 20.0;
        close(value_of(Trait::Patriot, &e, &ctx), gained);
        let held = RulesEmployee {
            trait_production: 2.0,
            bonus: 0.3,
            traits: Some(Rc::from([Held { code: Code::Known(Trait::Patriot), arg: None }])),
            ..e
        };
        close(value_of(Trait::Patriot, &held, &ctx), gained);
    }

    #[test]
    fn the_traits_that_move_the_ordinary_production_are_listed() {
        let mut seed: u64 = 1;
        let mut next = |n: usize| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) as usize % n
        };
        let text = |options: &[&str], i: usize| options.get(i).map(|&t| Rc::<str>::from(t));
        let args = ["production", "responsibility", "luck", "ammo", "match"];
        for &t in TRAITS {
            if unpaid_production(t) || !has_hourly(t) {
                continue;
            }
            let mut moved = false;
            for _ in 0..3000 {
                let s = Situation {
                    gender: text(&["male", "female"], next(3)),
                    coworkers: next(5) as f64,
                    female_coworkers: next(3) as f64,
                    same_nationality_coworkers: [None, Some(true), Some(false)][next(3)],
                    home_core: [None, Some(true), Some(false)][next(3)],
                    other_nationalities: next(4) as f64,
                    stronger_coworker: next(2) == 1,
                    weaker_coworker: next(2) == 1,
                    weaker_count: next(3) as f64,
                    better_paid: next(3) as f64,
                    coworker_happiness: [None, Some(20.0), Some(80.0)][next(3)],
                    product: text(&["ammo", "bread"], next(3)),
                    income_tax: [0.0, 10.0, 40.0][next(3)],
                    has_tool: next(2) == 1,
                    small_storage: next(2) == 1,
                    storage_full: next(2) == 1,
                    nationality: text(&["IE", "FR"], next(3)),
                    place: text(&["homeCore", "home", "abroad"], next(4)),
                    ..Situation::default()
                };
                let days = [0.0, 3.0, 30.0, 200.0, 900.0][next(5)];
                let mut x = OrdinaryPass {
                    situation: &s,
                    production: 10.0,
                    arg: text(&args, next(args.len() + 1)),
                    age: [18.0, 25.0, 40.0, 55.0, 64.0][next(5)],
                    tenure_days: days,
                    employed_days: days,
                };
                hourly(t, &mut x);
                moved |= x.production != 10.0;
            }
            assert_eq!(moved, moves_ordinary_production(t), "{}", t.rule().code);
        }
    }

    // A Mentor at 7 beside a coworker at 8 gives them +2 once she is past
    // them, which pays: nothing stops her path. One training raises her
    // Production by 2 half the time. The path's average end, 8, doesn't
    // pass the coworker; half the careers do, from the day of the training.
    #[test]
    fn a_crossing_that_pays_counts_over_the_chances_of_the_points_risen() {
        let (mentor, ctx) = below_eight(&[Trait::Mentor]);
        let e = RulesEmployee { production: 7.0, ..mentor };
        let at = |production: f64| RulesEmployee { production, ..e.clone() };
        let passed = production_shift(&e, &at(9.0), &ctx);
        assert!(passed > 0.0);
        close(production_shift(&e, &at(8.0), &ctx), 0.0);
        assert_eq!(path_room(&e, &ctx, 10.0), f64::INFINITY);
        let step = PathStep { production: 1.0, rises: [0.0, 0.5, 0.0, 0.0], ..PathStep::default() };
        let end = path_employee(&e, &step, 1.0);
        close(end.production, 8.0);
        let weight = path_weight(&[1.0], 1.0, working_days(&e), 0.0);
        assert!(weight > 0.9);
        let shifts = Shifts::default();
        let spread =
            crossing_spread(&e, &ctx, &step, &[1.0], f64::INFINITY, &e, end.production, &shifts);
        close(spread, weight * 0.5 * passed);
        // Two trainings: a quarter of the careers pass on the first day,
        // three quarters by the second; the average (9) passes on the
        // first.
        let end = path_employee(&e, &step, 2.0);
        let days = working_days(&e);
        let spread = crossing_spread(
            &e,
            &ctx,
            &step,
            &[1.0, 1.0],
            f64::INFINITY,
            &e,
            end.production,
            &Shifts::default(),
        );
        let along = (1.0 / days) * 0.5 * passed + (days - 2.0) / days * 0.75 * passed;
        let weight = path_weight(&[1.0, 1.0], 1.0, days, 0.0);
        close(spread, along - weight * production_shift(&e, &end, &ctx));
    }

    // Each training raises Production by 1 or 2 points half the time. One
    // point short of the stop a hand takes its best card raising it by 1 at
    // most, a quarter of the time a point and otherwise Responsibility; at
    // the stop, Responsibility. With room for every rise the path rises by
    // the chances alone.
    #[test]
    fn a_stopped_path_takes_the_best_card_short_of_the_stop() {
        let rises = [0.25, 0.25, 0.0, 0.0];
        let resp = |r: f64| PathStats { responsibility: r, ..PathStats::default() };
        let step = PathStep {
            production: 0.75,
            rises,
            held: [
                HeldStep { stats: resp(1.0), ..HeldStep::default() },
                HeldStep { rises: [0.25, 0.0, 0.0, 0.0], stats: resp(0.5), drop: 0.0 },
                HeldStep { rises, ..HeldStep::default() },
                HeldStep { rises, ..HeldStep::default() },
            ],
            ..PathStep::default()
        };
        assert_eq!(path_stop(&step, &[1.0], f64::INFINITY), None);
        let one = path_stop(&step, &[1.0], 1.0).unwrap();
        close(one.gain, 0.25);
        close(one.held.responsibility, 0.5);
        let two = path_stop(&step, &[1.0, 1.0], 1.0).unwrap();
        // The second training: from 0 (3/4) as the first; from the stop
        // (1/4) Responsibility.
        close(two.gain, 0.25 + 0.75 * 0.25);
        close(two.held.responsibility, 0.5 + 0.75 * 0.5 + 0.25);
        let free = path_stop(&step, &[1.0, 0.5], 4.0).unwrap();
        close(free.gain, 1.5 * 0.75);
        close(free.held.responsibility, 0.0);
        // At the path's end: the stopped Production, and the held
        // trainings' Responsibility on top of the step's.
        let (e, _) = below_eight(&[]);
        let end = path_employee_stopped(&e, &step, 2.0, Some(two));
        close(end.production, 4.0 + two.gain);
        close(end.responsibility, e.responsibility + two.held.responsibility);
        close(path_employee_stopped(&e, &step, 2.0, None).production, 5.5);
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
            female: None,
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
    // rarity at it, never under 1: a loss counts only down to 1 now. The
    // later hands still see the points lost: Retrain out of Luck needs 3,
    // and a later Luck drill wins them back before the shown Luck moves.
    #[test]
    fn retrain_out_of_luck_at_the_floor_loses_nothing_now() {
        let ctx = Context { future_training: true, ..loot_context(false) };
        let now = loot_context(false);
        let drill = |e: &RulesEmployee, delta: f64, ctx: &Context| {
            card_value(e, &Card::drill(Stat::Luck, delta), ctx, 0.0, &Memo::default()).unwrap()
        };
        // Luck 3 beside a Jinx: the game reports 1, and 1 after Retrain's 2.
        let jinxed = RulesEmployee {
            luck: 3.0,
            training_luck: Some(1.0),
            potential_left: 4.0,
            ..lucky(&[])
        };
        close(drill(&jinxed, -2.0, &now), 0.0);
        let later = later_hands_value(&jinxed, -2.0, None, &ctx, &Memo::default(), None);
        assert!(later < 0.0);
        close(drill(&jinxed, -2.0, &ctx), later);
        // Reported 2: Retrain's 2 take one point now, as a loss of 1 does,
        // and leave one more for a later drill to win back.
        let two = RulesEmployee { training_luck: Some(2.0), ..jinxed.clone() };
        assert!(drill(&two, -1.0, &now) < 0.0);
        close(drill(&two, -2.0, &now), drill(&two, -1.0, &now));
        assert!(drill(&two, -2.0, &ctx) < drill(&two, -1.0, &ctx));
    }

    // Two outcomes can both leave the shown Luck at 1 and still leave
    // different sums and own Luck: a later Luck drill wins back a different
    // number of points. Each keeps its own later hands, in a shared memo
    // as in a fresh one, with the path cards' values given too.
    #[test]
    fn outcomes_below_the_floor_keep_their_own_later_hands() {
        let ctx = Context { future_training: true, ..loot_context(false) };
        let check = |e: &RulesEmployee, deltas: [f64; 2]| {
            let paths = later_path_cards(e, &ctx, &Memo::default());
            let stays = || Stays::new(paths.iter().map(|c| (c.clone(), 1.0)).collect());
            let value = |d: f64, memo: &Memo, stays: Option<&Stays>| {
                later_hands_value(e, d, None, &ctx, memo, stays)
            };
            let fresh = deltas.map(|d| value(d, &Memo::default(), None));
            let fresh_stays = deltas.map(|d| value(d, &Memo::default(), Some(&stays())));
            assert!(fresh[0] != fresh[1], "{fresh:?}");
            for order in [[0, 1], [1, 0]] {
                let (memo, shared) = (Memo::default(), stays());
                for i in order {
                    close(value(deltas[i], &memo, None), fresh[i]);
                    close(value(deltas[i], &memo, Some(&shared)), fresh_stays[i]);
                }
            }
        };
        // Luck 3, reported 2: a loss of 1 or 2 shows 1 either way.
        let two = RulesEmployee {
            luck: 3.0,
            training_luck: Some(2.0),
            potential_left: 4.0,
            ..lucky(&[])
        };
        check(&two, [-1.0, -2.0]);
        // Luck 1, reported -1 (shown 1): a gain of 1 or 2 shows 1 either way.
        let below = RulesEmployee { luck: 1.0, training_luck: Some(-1.0), ..two };
        check(&below, [1.0, 2.0]);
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
    // counts now only what it lifts the shown Luck above 1. The later hands
    // count the whole gain: it opens Retrain out of Luck, and later Luck
    // drills lift the shown Luck at once.
    #[test]
    fn a_gain_below_the_floor_counts_what_it_lifts_above_it() {
        let ctx = Context { future_training: true, ..loot_context(false) };
        let now = loot_context(false);
        let drill = |e: &RulesEmployee, delta: f64, ctx: &Context| {
            card_value(e, &Card::drill(Stat::Luck, delta), ctx, 0.0, &Memo::default()).unwrap()
        };
        let below = RulesEmployee {
            luck: 1.0,
            training_luck: Some(-1.0),
            potential_left: 4.0,
            ..lucky(&[])
        };
        let at_one = RulesEmployee { training_luck: Some(1.0), ..below.clone() };
        close(drill(&below, 2.0, &now), 0.0);
        assert!(drill(&at_one, 1.0, &now) > 0.0);
        let later = later_hands_value(&below, 2.0, None, &ctx, &Memo::default(), None);
        assert!(later > 0.0);
        close(drill(&below, 2.0, &ctx), later);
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

    // Each card's chance to be a hand's best, dealt as `expected_best` deals
    // them: the chances add up to 1 and weigh the values to its result.
    #[test]
    fn best_chances_weigh_to_the_expected_best() {
        let card = |kind: Kind, value: f64| PoolCard::new(Card::new(kind), value);
        let cards = [
            PoolCard::new(Card::drill(Stat::Production, 1.0), 0.0),
            PoolCard::new(Card::drill(Stat::Luck, 1.0), 10.0),
            card(Kind::Negotiation, 5.0),
            card(Kind::HealthKick, 6.0),
        ];
        let three = [vec![0.0, 10.0], vec![5.0], vec![6.0]];
        for k in [1.0, 2.0, 3.0] {
            let chances = best_chances(&cards, k);
            close(chances.iter().sum(), 1.0);
            let weighed = cards.iter().zip(&chances).fold(0.0, |s, (c, p)| s + c.value * p);
            close(weighed, expected_best(&three, k));
        }
        // Equal values: the first listed counts as the best.
        let tie = [card(Kind::Negotiation, 1.0), card(Kind::HealthKick, 1.0)];
        assert_eq!(best_chances(&tie, 2.0), vec![1.0, 0.0]);
    }

    // The path's share by day adds up to its weight over whole days: the
    // trainings come k / rate days on.
    #[test]
    fn path_shares_add_up_to_its_weight() {
        let six = [1.0; 6];
        for (hands, rate, days) in [
            (&six[..], 1.0, 37.0),
            (&[1.0; 3][..], 2.0, 10.0),
            (&[1.0; 12][..], 1.0, 8.0),
            (&[1.0, 0.9, 0.5, 0.2][..], 1.0, 9.0),
        ] {
            // Over the days worked, of the day of a return the part worked.
            for away in [0.0, 0.25, 1.0, 1.5, 2.75] {
                let worked = |d: f64| (d + 1.0 - away).clamp(0.0, 1.0);
                let shares: f64 = (0..days as usize)
                    .map(|d| d as f64)
                    .map(|d| worked(d) * path_share(hands, rate, d, away))
                    .sum();
                close(shares, path_weight(hands, rate, days, away) * (days - away));
            }
        }
        assert_eq!(path_share(&six, 1.0, 0.0, 0.0), 0.0);
        assert_eq!(path_share(&six, 1.0, 6.0, 0.0), 1.0);
        // Three trainings a day, all taken in the first 24 hours. Back after
        // 12 hours: over the 12 worked, the one at 8 hours counts whole, the
        // one at 16 for 8 of the 12, and the one at 24 not yet.
        close(path_share(&[1.0; 3], 3.0, 0.0, 0.5), (1.0 + 8.0 / 12.0) / 3.0);
        assert_eq!(path_share(&[1.0; 3], 3.0, 0.0, 2.0), 1.0 / 3.0);
    }

    // Without a Second Wind to take, every training left is taken and takes
    // a card. With one, the potential it adds is taken too, no more than
    // the room under the cap holds, and none past the working days.
    #[test]
    fn later_second_winds_add_the_trainings_they_give() {
        let plain = vec![Later { taken: 1.0, wind: 0.0, spent: 0.0 }; 3];
        let capped = vec![Later { taken: 1.0, wind: 0.0, spent: 1.0 }; 3];
        let every = |w: &[(f64, f64)]| vec![w.to_vec(); 20];
        assert_eq!(trainings_taken(3.0, 0.0, 99.0, &every(&[(2.0, 0.5)])), capped);
        assert_eq!(trainings_taken(3.0, 6.0, 99.0, &every(&[])), plain);
        let sum = |t: &[Later], f: fn(&Later) -> f64| t.iter().map(f).sum::<f64>();
        let t = trainings_taken(3.0, 6.0, 99.0, &every(&[(2.0, 0.3), (3.0, 0.1)]));
        let added = t.iter().map(|x| x.wind).sum::<f64>();
        assert!(added > 0.0);
        // Each Second Wind taken adds 2 or 3: the trainings are the 3 left
        // and what they add.
        let gained = trainings_taken(3.0, 6.0, 99.0, &every(&[(2.0, 0.3)]));
        close(sum(&gained, |x| x.taken), 3.0 + 2.0 * sum(&gained, |x| x.wind));
        // A room of 2 holds one +2 at most, and no +3.
        let one = trainings_taken(3.0, 2.0, 99.0, &every(&[(2.0, 0.9), (3.0, 0.05)]));
        let once = sum(&one, |x| x.wind);
        assert!(once > 0.9 && once <= 1.0 + 1e-12, "{once}");
        close(sum(&one, |x| x.taken), 3.0 + 2.0 * sum(&one, |x| x.wind));
        // No Second Wind whose trainings come after the working days':
        // with room for one training, the 3 left already fill them.
        let short = trainings_taken(3.0, 6.0, 1.0, &every(&[(2.0, 0.5)]));
        close(sum(&short, |x| x.taken), 3.0);
        // A Second Wind turns up at the trainings `winds` lists only.
        let first = trainings_taken(3.0, 6.0, 99.0, &[vec![(2.0, 0.5)]]);
        close(sum(&first, |x| x.wind), 0.5);
        close(sum(&first, |x| x.taken), 4.0);
        // A +2 that fills a room of 2 leaves every training after it
        // without a Second Wind to deal: 3 trainings, whenever it comes.
        let fills = trainings_taken(3.0, 2.0, 99.0, &every(&[(2.0, 0.5)]));
        close(sum(&fills, |x| x.spent), 3.0);
        assert_eq!(fills[0].spent, 0.0);
    }

    // Three working days, one training a day, one training left and room
    // for two +2s. A +2 at the first training fills the days: the trainings
    // after it are the last two days. A second +2 at the second training
    // would add trainings after the working days, so its hand takes its
    // other card instead.
    #[test]
    fn a_later_second_wind_needs_its_trainings_in_the_working_days() {
        let winds = [vec![(2.0, 1.0)], vec![(2.0, 0.9)], vec![(2.0, 0.9)]];
        let t = trainings_taken(1.0, 4.0, 3.0, &winds);
        let sum = |f: fn(&Later) -> f64| t.iter().map(f).sum::<f64>();
        close(sum(|x| x.wind), 1.0);
        close(sum(|x| x.taken), 3.0);
        assert_eq!(t.len(), 3);
        close(t[1].hand(), 1.0);
        close(t[2].hand(), 1.0);
        // With a day more, the second +2's first training fits.
        let longer = trainings_taken(1.0, 4.0, 4.0, &winds);
        close(longer[1].wind, 0.9);
    }

    // A later hand that takes a Cram loses the training after it: the
    // trainings taken are those left less the Crams, none where it would
    // take the last one. A Cram lowers the potential's maximum, so the room
    // under the cap grows.
    #[test]
    fn later_crams_take_away_the_trainings_they_cost() {
        let sum = |t: &[Later]| t.iter().map(|x| x.taken).sum::<f64>();
        close(sum(&trainings_dealt(8.0, 0.0, 99.0, &[], 0.0)), 8.0);
        close(sum(&trainings_dealt(8.0, 0.0, 99.0, &[], 1.0)), 4.0);
        close(sum(&trainings_dealt(7.0, 0.0, 99.0, &[], 1.0)), 4.0);
        close(sum(&trainings_dealt(2.0, 0.0, 99.0, &[], 0.5)), 1.5);
        // Every hand a card, Crams' too.
        assert!(trainings_dealt(8.0, 0.0, 99.0, &[], 0.3).iter().all(|x| x.wind == 0.0));
        // A Cram's room holds a later +1.
        let freed = trainings_dealt(3.0, 0.0, 99.0, &[vec![], vec![(1.0, 1.0)]], 1.0);
        close(freed[1].wind, 1.0);
        close(sum(&freed), 3.0);
        // An employee whose later hands take a Cram now and then: the
        // hands the path counts are the trainings left less those Crams.
        let e = RulesEmployee {
            potential_left: 8.0,
            potential_max: Some(CFG.potential_max_cap),
            age: CFG.retire_age - 40.0,
            production: 6.0,
            responsibility: 4.0,
            ..reported(5.0)
        };
        let (ctx, memo) = (Context::default(), Memo::default());
        let cram = later_cram(&e, &ctx, &memo);
        assert!(cram > 0.01, "{cram}");
        let hands: f64 = later_hands(&e, &ctx, &memo).iter().sum();
        assert!(hands < 8.0 - 3.0 * cram && hands > 8.0 - 8.0 * cram, "{hands} hands at {cram}");
        let step = path_step(&e, &ctx, &memo);
        let end = path_end(&e, &ctx, &memo).unwrap();
        close(end.employee.production, path_employee(&e, &step, hands).production);
    }

    // Second Wind's added hands, where later hands take a Cram now and then:
    // each counts whole, its value having paid for the training its Cram
    // takes away.
    #[test]
    fn a_later_crams_training_is_paid_once() {
        let e = RulesEmployee {
            potential_left: 8.0,
            potential_max: None,
            age: CFG.retire_age - 40.0,
            production: 6.0,
            responsibility: 4.0,
            ..reported(5.0)
        };
        let (ctx, memo) = (Context::default(), Memo::default());
        assert!(later_cram(&e, &ctx, &memo) > 0.01);
        let hand = later_training(&e, &ctx, &Quote::Model, 1.0, &memo, false).ok().unwrap();
        let added: f64 = [9.0, 10.0]
            .iter()
            .map(|k| {
                let at = k / e.trainings_per_day;
                (hand.on(&e, at) - energy_on(&ctx.energy, at)).max(0.0)
            })
            .sum();
        close(model_only(second_wind_value(&e, 2.0, &ctx, 1.0, &Price::Model, &memo)), added);
    }

    // A Second Wind now takes room a later one would have taken: the hand
    // that would have gone on it takes a card, so it adds hands though
    // the trainings come to the same.
    #[test]
    fn a_second_wind_frees_the_hands_later_ones_would_take() {
        let winds = vec![vec![(2.0, 0.5)]; 20];
        let without = trainings_taken(3.0, 2.0, 99.0, &winds);
        let with = trainings_taken(5.0, 0.0, 99.0, &winds);
        let flat = |v: f64| move |_| LaterValue { hand: v, spent: v };
        let hands = added_trainings(&without, &with, flat(1.0), |_| 0.0);
        let trainings = added_trainings(&without, &with, flat(0.0), |_| -1.0);
        assert!(hands > trainings && hands < 2.0, "{hands} hands, {trainings} trainings");
        // Not worth its energy: not taken.
        assert_eq!(added_trainings(&without, &with, flat(1.0), |_| 2.0), 0.0);
        // Its trainings come once the room is used up, dealt without
        // Second Winds: worth those hands.
        let poorer =
            added_trainings(&without, &with, |_| LaterValue { hand: 1.0, spent: 0.5 }, |_| 0.0);
        assert!(poorer < hands, "{poorer} against {hands}");
    }

    // Once the cap leaves no room for a Second Wind, a Rare hand needs a
    // third card beside Negotiation and Wild Card. A bad trait's Rehab is
    // one, so a Rehab takes those hands away: a later hand gains less from
    // losing the trait where it is spent.
    #[test]
    fn a_rehab_counts_the_rare_hands_its_trait_kept() {
        let greedy = Held { code: Code::Known(Trait::Greedy), arg: None };
        let e = RulesEmployee {
            potential_max: Some(CFG.potential_max_cap - 2.0),
            age: CFG.retire_age - 40.0,
            production: 2.0,
            responsibility: 3.0,
            wage: Some(0.05),
            wage_expectation: 0.1,
            negotiation_expectation: Some(1.0),
            traits: Some(Rc::from([greedy])),
            ..reported(5.0)
        };
        let (ctx, memo) = (Context::default(), Memo::default());
        let rare = |p: &Pool| p.0[2].iter().map(|c| c.card.kind).collect::<Vec<_>>();
        let now = later_pool(&e, &ctx, &memo);
        let kinds = rare(&without_winds(&e, &now));
        let three = [Kind::Negotiation, Kind::Rehab, Kind::WildCard];
        assert!(kinds.len() == 3 && three.iter().all(|k| kinds.contains(k)));
        assert!(later_trainings(&e, &ctx, &memo).iter().any(|t| t.spent > 0.0));
        let gain = later_hand_gain(&e, 0.0, Some(&[]), &ctx, &memo).value(&e, &ctx, &memo);
        assert!(gain.spent.value < gain.hand.value - 1.0, "{gain:?}");
    }

    // A Rare pool of two cards (Second Wind +2 and Wild Card, no
    // Negotiation left) deals no hand. A later Cut corners' bad trait adds
    // its Rehab, a third card: from then on Rare hands are dealt, and each
    // holds the +2.
    #[test]
    fn a_later_bad_trait_opens_a_short_rare_pool() {
        let e = RulesEmployee {
            potential_max: Some(CFG.potential_max_cap - 6.0),
            age: CFG.retire_age - 40.0,
            production: 2.0,
            responsibility: 3.0,
            negotiation_expectation: Some(0.0),
            ..reported(5.0)
        };
        let (ctx, memo) = (Context::default(), Memo::default());
        let pool = later_pool(&e, &ctx, &memo);
        let rare: Vec<Kind> = pool.0[2].iter().map(|c| c.card.kind).collect();
        assert!(rare == [Kind::SecondWind, Kind::WildCard]);
        let (luck, hand) = (training_luck(&e), later_hand(&e, &ctx, &memo).hand);
        let rare_wind = |pool: &Pool| -> Vec<f64> {
            wind_of(&e, &ctx, pool, luck, hand, &memo, e.traits())
                .iter()
                .map(|w| w.iter().filter(|x| x.0 == 2.0).map(|x| x.1).sum())
                .collect()
        };
        // Cut corners the best card of every hand it is dealt in.
        let mut cutting = (*pool).clone();
        for c in cutting.0[1].iter_mut().filter(|c| c.card.kind == Kind::CutCorners) {
            c.value = 1e4;
        }
        let mut clean = cutting.clone();
        clean.0[1].retain(|c| c.card.kind != Kind::CutCorners);
        assert!(rare_wind(&clean).iter().all(|&p| p == 0.0));
        let later = rare_wind(&cutting);
        assert_eq!(later[0], 0.0);
        assert!(later.windows(2).all(|w| w[1] > w[0]), "{later:?}");
    }

    // A Rehab that takes away the only bad trait leaves a Rare pool of
    // Negotiation, Second Wind and Wild Card: a later bad trait adds its
    // Rehab again, and a Rare hand then deals Second Wind beside the Wild
    // Card more often. A Wild Card can deal the trait just lost, so it
    // brings a bad trait as often as for an employee who never held it.
    #[test]
    fn later_wild_card_risk_reads_the_traits_after_the_card() {
        let held = |t: Trait| Held { code: Code::Known(t), arg: None };
        let without = RulesEmployee {
            potential_max: Some(CFG.potential_max_cap - 6.0),
            age: CFG.retire_age - 40.0,
            production: 2.0,
            responsibility: 3.0,
            wage: Some(0.05),
            wage_expectation: 0.1,
            negotiation_expectation: Some(1.0),
            traits: Some(Rc::from([])),
            ..reported(5.0)
        };
        let ctx = Context::default();
        let codes = |e: &RulesEmployee| codes_of(e.traits());
        for bad in [Trait::Greedy, Trait::Jinx] {
            let with = RulesEmployee { traits: Some(Rc::from([held(bad)])), ..without.clone() };
            let (risk_with, risk_without) = (
                wild_card_risk(&codes(&with), None).unwrap(),
                wild_card_risk(&codes(&without), None).unwrap(),
            );
            assert!(risk_with < risk_without, "{risk_with} against {risk_without}");
            let memo = Memo::default();
            let later = later_hand_gain(&with, 0.0, Some(&[]), &ctx, &memo);
            assert!(!later.pool.0[2].iter().any(|c| c.card.kind == Kind::Rehab));
            // Wild Card the best card of every hand it is dealt in.
            let mut wild = (*later.pool).clone();
            for c in wild.0[2].iter_mut().filter(|c| c.card.kind == Kind::WildCard) {
                c.value = 1e4;
            }
            let hand = later_hand(&with, &ctx, &memo).hand;
            let opens = |e: &RulesEmployee, traits: &[Held], memo: &Memo| -> Vec<f64> {
                wind_of(e, &ctx, &wild, later.luck, hand, memo, traits)
                    .iter()
                    .map(|w| w.iter().filter(|x| x.0 == 2.0).map(|x| x.1).sum())
                    .collect()
            };
            let after = opens(&with, &[], &memo);
            let fresh = opens(&without, without.traits(), &Memo::default());
            assert!(
                after.iter().zip(&fresh).all(|(a, b)| (a - b).abs() < 1e-12),
                "{after:?} against {fresh:?}"
            );
            assert!(after.last() > after.first(), "{after:?}");
            // The later hands after the Rehab take their Second Winds at
            // those odds.
            let winds = wind_of(&with, &ctx, &later.pool, later.luck, hand, &memo, &[]);
            let taken = trainings_taken(
                trainings_left(&with),
                wind_room(&with),
                most_trainings(&with),
                &winds,
            );
            assert!(*later.taken == taken[..]);
        }
        // Modest gained rules out Greedy, Climber and Envious: a Wild Card
        // brings a bad trait less often after it.
        let modest = [held(Trait::Modest)];
        assert!(
            wild_card_risk(&codes_of(&modest), None).unwrap()
                < wild_card_risk(&codes(&without), None).unwrap()
        );
        let memo = Memo::default();
        let later = later_hand_gain(&without, 0.0, Some(&modest), &ctx, &memo);
        let hand = later_hand(&without, &ctx, &memo).hand;
        let winds = wind_of(&without, &ctx, &later.pool, later.luck, hand, &memo, &modest);
        let taken = trainings_taken(
            trainings_left(&without),
            wind_room(&without),
            most_trainings(&without),
            &winds,
        );
        assert!(*later.taken == taken[..]);
    }

    // A Double down's hand is priced at a boosted employee, whose own pool
    // deals no Double down. The later hands after it are dealt without the
    // boost: a card priced after a Double down is priced as on its own.
    #[test]
    fn a_double_down_priced_first_changes_no_later_hand() {
        let e = RulesEmployee {
            potential_max: Some(CFG.potential_max_cap - 6.0),
            age: CFG.retire_age - 40.0,
            production: 2.0,
            responsibility: 3.0,
            ..reported(5.0)
        };
        let ctx = Context::default();
        let drill = Card::drill(Stat::Luck, 2.0);
        let alone = card_value(&e, &drill, &ctx, 1.0, &Memo::default());
        let memo = Memo::default();
        assert!(card_value(&e, &Card::new(Kind::DoubleDown), &ctx, 1.0, &memo).is_some());
        assert!(
            later_pool(&e, &ctx, &memo).0.iter().flatten().any(|c| c.card.kind == Kind::DoubleDown)
        );
        let after = card_value(&e, &drill, &ctx, 1.0, &memo);
        assert!(after == alone, "{after:?} against {alone:?}");
    }

    // Later Second Winds deal more hands for a Luck gain to make rarer: it
    // is worth more with room under the cap than at the cap.
    #[test]
    fn a_luck_gain_counts_the_later_second_winds() {
        let e = |potential_max| RulesEmployee {
            potential_max: Some(potential_max),
            age: CFG.retire_age - 40.0,
            ..reported(9.0)
        };
        let ctx = Context::default();
        let room = e(6.0);
        let taken: f64 =
            later_trainings(&room, &ctx, &Memo::default()).iter().map(|t| t.taken).sum();
        assert!(taken > 4.0, "{taken}");
        let at_cap = e(CFG.potential_max_cap);
        let capped = later_trainings(&at_cap, &ctx, &Memo::default());
        assert!(capped.iter().all(|t| t.wind == 0.0 && t.taken <= 1.0 && t.spent == t.taken));
        // A Second Wind's trainings are worth as much at any later
        // training, the other cards less: later hands take one more often
        // (where no later bad trait's Rehab joins the Rare hands).
        let memo = Memo::default();
        let mut pool = (*later_pool(&room, &ctx, &memo)).clone();
        pool.0[1].retain(|c| c.card.kind != Kind::CutCorners);
        let hand = later_hand(&room, &ctx, &memo).hand;
        let winds = wind_of(&room, &ctx, &pool, training_luck(&room), hand, &memo, room.traits());
        let chance = |w: &Winds| w.iter().map(|x| x.1).sum::<f64>();
        let (first, last) = (chance(&winds[0]), chance(&winds[winds.len() - 1]));
        assert!(first > 0.0 && last > first, "{first} then {last}");
        let with_room = future_luck_value(&room, 2.0, &ctx, &Memo::default());
        let capped = future_luck_value(&at_cap, 2.0, &ctx, &Memo::default());
        assert!(with_room > capped, "{with_room} against {capped}");
    }

    // The path moves the wage as a card's stats do.
    #[test]
    fn the_path_moves_the_wage_as_a_drill_does() {
        let e = RulesEmployee { wage: Some(0.75), ..RulesEmployee::default() };
        let drill = card_outcomes(&e, &Card::drill(Stat::Production, 1.0), &Context::default());
        let step = PathStep { production: 0.5, ..PathStep::default() };
        let path = path_employee(&e, &step, 2.0);
        assert_eq!(path.production, drill[0].next.production);
        assert_eq!(path.wage, drill[0].next.wage);
    }

    // A Climber's raise follows the paid Production, as a card's does: a
    // lower wage expectation along the path leaves it where it is.
    #[test]
    fn the_path_keeps_a_climbers_raise_through_negotiation() {
        let climber = Held { code: Code::Known(Trait::Climber), arg: None };
        let e = RulesEmployee {
            production: 4.0,
            wage: Some(0.75),
            wage_expectation: 1.0,
            climber_raise: Some(0.1),
            traits: Some(Rc::from([climber])),
            ..RulesEmployee::default()
        };
        let ctx = Context::default();
        let lower = PathStep { wage_expectation: -0.2, ..PathStep::default() };
        let path = path_employee(&e, &lower, 1.0);
        close(path.wage_expectation, 0.8);
        assert_eq!(path.climber_raise, Some(0.1));
        let negotiation = Card { drop: 0.2, ..Card::new(Kind::Negotiation) };
        let direct = card_outcomes(&e, &negotiation, &ctx);
        assert_eq!(direct[0].next.climber_raise, path.climber_raise);
        // A Production point moves the raise by the paid Production.
        let drill = card_outcomes(&e, &Card::drill(Stat::Production, 1.0), &ctx);
        let step = PathStep { production: 1.0, wage_expectation: -0.2, ..PathStep::default() };
        let path = path_employee(&e, &step, 1.0);
        let raise = path.climber_raise.unwrap();
        close(raise, drill[0].next.climber_raise.unwrap());
        close(raise, 0.1 * paid_production(&path) / paid_production(&e));
    }

    // Responsibility along the path adds its happiness, up to the cap, and
    // the production bonus that happiness gives, as the projection has it.
    #[test]
    fn the_paths_responsibility_adds_happiness_and_bonus() {
        let e = RulesEmployee {
            production: 4.0,
            responsibility: 2.0,
            happiness: Some(98.0),
            bonus: 0.3,
            ..RulesEmployee::default()
        };
        let ctx = Context::default();
        let step = PathStep { responsibility: 1.0, ..PathStep::default() };
        let path = path_employee(&e, &step, 1.0);
        assert_eq!(path.happiness, Some(CFG.happiness_max));
        close(path.bonus, 0.32);
        // Another point at the end adds no happiness.
        let responsibility = Card::drill(Stat::Responsibility, 1.0);
        assert_eq!(hourly_gain(&path, &responsibility, &ctx), Some(0.0));
        // Below the cap, later Responsibility makes a Production point earn
        // more.
        let low = RulesEmployee { happiness: Some(60.0), ..e.clone() };
        let path = path_employee(&low, &step, 2.0);
        assert_eq!(path.happiness, Some(60.0 + 2.0 * CFG.responsibility_happiness));
        let production = Card::drill(Stat::Production, 1.0);
        let gain = |x: &RulesEmployee| hourly_gain(x, &production, &ctx).unwrap();
        let bonus = 2.0 * CFG.responsibility_happiness / 100.0;
        close(gain(&path) - gain(&low), bonus * ctx.sell_ratio / CFG.output_divisor);
        // Unknown happiness isn't capped.
        let unknown = RulesEmployee { happiness: None, ..e.clone() };
        let path = path_employee(&unknown, &step, 1.0);
        assert_eq!(path.happiness, None);
        close(path.bonus, 0.3 + CFG.responsibility_happiness / 100.0);
    }

    // Negotiation lowers the base expectation no further than the floor:
    // once it would cross it the game deals none, and the path stops there.
    // A Long contract offered now keeps a value at the path's end.
    #[test]
    fn the_path_stops_negotiating_at_the_wage_floor() {
        let e = |expectation: f64, left: f64| RulesEmployee {
            production: 5.0,
            responsibility: 3.0,
            luck: 3.0,
            wage: Some(0.5),
            wage_expectation: expectation,
            negotiation_expectation: Some(expectation),
            potential_left: left,
            age: CFG.retire_age - 37.0,
            traits: Some(Rc::from([])),
            ..RulesEmployee::default()
        };
        let ctx = Context::default();
        for (expectation, left) in [(0.75, 10.0), (0.85, 30.0)] {
            let e = e(expectation, left);
            let memo = Memo::default();
            let step = path_step(&e, &ctx, &memo);
            let count: f64 = later_hands(&e, &ctx, &memo).iter().sum();
            let path = path_employee(&e, &step, count);
            assert!(path.wage_expectation >= CFG.wage_floor - 1e-9, "{}", path.wage_expectation);
            let base = path.negotiation_expectation.unwrap();
            assert!(base >= CFG.wage_floor - 1e-9, "{base}");
            // The hands past the floor take other cards: they add Production.
            assert!(path.production > e.production + count * step.production);
            // A card taken now that lowers the expectation reaches the
            // floor sooner: the trainings it frees add Production.
            let end = path_end(&e, &ctx, &memo).unwrap();
            let lc = Card { drop: CFG.cards.long_contract_drop, ..Card::new(Kind::LongContract) };
            let negotiation = Card { drop: 0.05, ..Card::new(Kind::Negotiation) };
            for c in [lc, negotiation] {
                let Some(now) = card_outcomes(&e, &c, &ctx).into_iter().next() else {
                    continue;
                };
                let with = lowered_end(&now, &end.step, end.count).next;
                close(negotiation_base(&with), negotiation_base(&end.employee));
                assert!(with.production > end.employee.production);
                assert!(at_path_end(&e, &end, &c, &ctx, &[], None).unwrap() > 0.0);
            }
        }
        // Room for one 0.05 Negotiation: the trainings after it add the
        // floored step.
        let e = e(0.75, 10.0);
        let floored = PathStats { production: 1.0, ..PathStats::default() };
        let step = PathStep {
            production: 0.5,
            wage_expectation: -0.05,
            drop: 0.05,
            floored,
            ..PathStep::default()
        };
        let path = path_employee(&e, &step, 4.0);
        close(path.production, e.production + 0.5 + 3.0);
        close(path.wage_expectation, 0.7);
        close(path.negotiation_expectation.unwrap(), 0.7);
        // A 0.05 Negotiation now leaves every training to the other cards.
        let negotiation = Card { drop: 0.05, ..Card::new(Kind::Negotiation) };
        let now = card_outcomes(&e, &negotiation, &Context::default()).remove(0);
        let with = lowered_end(&now, &step, 4.0).next;
        close(with.production, e.production + 4.0);
        close(with.wage_expectation, 0.7);
    }

    // A Negotiation taken near the floor blocks the later ones: the hands
    // that would take one take their next best card, and the path counts
    // only its stats. The cards that change no stat are counted for the
    // trainings it blocks, from where its room runs out to where the room
    // without it would, each discounted to the days left when it comes.
    #[test]
    fn a_blocked_negotiation_hand_takes_its_next_best_card() {
        let e = RulesEmployee {
            production: 5.0,
            responsibility: 3.0,
            luck: 3.0,
            wage: Some(0.5),
            wage_expectation: 0.85,
            negotiation_expectation: Some(0.85),
            potential_left: 10.0,
            trainings_per_day: 1.0,
            age: CFG.retire_age - 37.0,
            traits: Some(Rc::from([])),
            ..RulesEmployee::default()
        };
        let ctx = Context::default();
        let memo = Memo::default();
        let step = path_step(&e, &ctx, &memo);
        // Without them a hand takes habits and Luck cards more often.
        assert!(step.drop > 0.0 && step.replaced.value > 0.0, "{step:?}");
        let days = working_days(&e);
        let discount = |k: f64| (days - k) / days;
        // Room for two average drops without the card, none with it: the
        // first two trainings are blocked; half a drop's room, half of one.
        let unit = PathStep { drop: 0.05, replaced: Worth::worked(10.0), ..PathStep::default() };
        close(blocked_value(&e, &unit, 4.0, 0.1, 0.0), 10.0 * (discount(1.0) + discount(2.0)));
        close(
            blocked_value(&e, &unit, 4.0, 0.1, 0.025),
            10.0 * (0.5 * discount(1.0) + discount(2.0)),
        );
        // No more than the trainings left; none once the room outlasts them.
        close(blocked_value(&e, &unit, 1.0, 0.1, 0.0), 10.0 * discount(1.0));
        assert_eq!(blocked_value(&e, &unit, 1.0, 0.3, 0.1), 0.0);
        // On the employee's own path a 0.1 Negotiation blocks some.
        let end = path_end(&e, &ctx, &memo).unwrap();
        assert!(blocked_value(&e, &end.step, end.count, 0.15, 0.05) > 0.0);
    }

    // Trainings left that add Production make a Negotiation worth more: its
    // cut is paid on every point they add. Without later trainings (or not
    // counting them) it is valued on today's Production.
    #[test]
    fn a_negotiation_counts_the_production_later_trainings_add() {
        let e = |left: f64| RulesEmployee {
            production: 2.0,
            responsibility: 3.0,
            luck: 2.0,
            wage: Some(0.05),
            wage_expectation: 0.1,
            negotiation_expectation: Some(1.0),
            potential_left: left,
            age: CFG.retire_age - 37.0,
            traits: Some(Rc::from([])),
            ..RulesEmployee::default()
        };
        let card = Card { drop: 0.05, ..Card::new(Kind::Negotiation) };
        let value =
            |e: &RulesEmployee, ctx: &Context| card_value(e, &card, ctx, 0.0, &Memo::default());
        let ctx = Context::default();
        let none = Context { future_training: false, ..Context::default() };
        assert!(path_step(&e(6.0), &ctx, &Memo::default()).production > 0.0);
        assert!(value(&e(6.0), &ctx) > value(&e(0.0), &ctx));
        assert_eq!(value(&e(6.0), &none), value(&e(0.0), &none));
        assert_eq!(value(&e(0.0), &ctx), value(&e(0.0), &none));
    }

    #[test]
    fn double_down_takes_common_out() {
        let plain = rarity_odds(2.0, 5.0);
        let boosted = hand_odds(2.0, 5.0, true);
        assert_eq!(boosted[0], 0.0);
        assert!((boosted.iter().sum::<f64>() - 1.0).abs() < 1e-12);
        assert!((boosted[2] / boosted[1] - plain[2] / plain[1]).abs() < 1e-12);
    }

    // A Second Wind in Double down's next hand: a boosted hand deals one
    // more often, and the card's own price (given quotes) counts its
    // trainings; the rules' price keeps it at nothing. With no room under
    // the cap no hand deals one, and the given price adds nothing for it.
    #[test]
    fn double_down_counts_the_second_winds_it_deals() {
        let ctx = Context::default();
        let prices = |e: &RulesEmployee| {
            let memo = Memo::default();
            let quote = |c: &Card| -> Result<Option<f64>, ()> {
                Ok(card_value(e, c, &ctx, 0.0, &Memo::default()))
            };
            let given = double_down_value(e, &ctx, 1.0, &Price::Given(&quote), &memo).unwrap();
            let rules = model_only(double_down_value(e, &ctx, 1.0, &Price::Model, &memo));
            (given, rules)
        };
        let e = RulesEmployee {
            potential_left: 1.0,
            potential_max: Some(8.0),
            ..RulesEmployee::default()
        };
        let (given, rules) = prices(&e);
        let capped = RulesEmployee { potential_max: Some(CFG.potential_max_cap), ..e };
        let (given_capped, rules_capped) = prices(&capped);
        let (winds, none) = (given - rules, given_capped - rules_capped);
        assert!(winds > none + 10.0, "{winds} against {none}");
    }

    // One training left, three working days, one a day, no energy cost and
    // room for a +2. A +2 in Double down's next hand (drawn on day one)
    // adds trainings on days two and three, after that hand's own: worth a
    // later hand at day two's discount, and nothing at day three, counted
    // once. No later Second Wind competes for its room: the hand's own
    // training was the only one left.
    #[test]
    fn double_downs_second_wind_comes_after_its_hand() {
        let ctx = Context::default();
        let e = RulesEmployee {
            potential_left: 1.0,
            potential_max: Some(CFG.potential_max_cap - 2.0),
            retire_in_days: Some(3.0),
            trainings_per_day: 1.0,
            ..RulesEmployee::default()
        };
        // Without a Health kick: with days this few left it is picked more
        // often the later the hand comes, which only a timed price sees.
        let quote = |c: &Card| -> Result<Option<f64>, Stopped> {
            Ok(match c.kind {
                Kind::HealthKick => None,
                _ => card_value(&e, c, &ctx, 0.0, &Memo::default()),
            })
        };
        let price = Quote::Given(&quote);
        let memo = Memo::default();
        let hand = later_training(&e, &ctx, &price, 1.0, &memo, false).ok().unwrap();
        assert!(hand.value > 0.0);
        let wind = next_hand_wind(&e, 2.0, &ctx, 1.0, &price, &memo).ok().unwrap();
        let scale = 2.0 / 3.0;
        close(wind * scale, hand.on(&e, 2.0));
        // Priced by the day each comes: also days two and three.
        let timed = |c: &Card, d: Dealt| -> Result<Option<f64>, Stopped> {
            Ok(quote(c)?.map(|v| worth_at(&e, v, d.at)))
        };
        let timed = Quote::Timed(&timed, Dealt::default());
        close(next_hand_wind(&e, 2.0, &ctx, 1.0, &timed, &memo).ok().unwrap(), wind);
        assert_eq!(next_hand_wind(&e, 2.0, &ctx, 0.0, &price, &memo).ok().unwrap(), 0.0);
        // The rules' own price keeps a Second Wind in its hands at nothing.
        let rules = model_only(double_down_value(&e, &ctx, 1.0, &Price::Model, &Memo::default()));
        assert!(rules.is_finite());
    }

    /// A card worth `v` now, taken `at` days from now: a Health kick's day
    /// is worth as much then.
    fn later_value(e: &RulesEmployee, c: &Card, v: f64, at: f64) -> f64 {
        let whole = if c.kind == Kind::HealthKick { v } else { 0.0 };
        Worth { value: v, apart: Apart { team: 0.0, whole } }.on(e, at)
    }

    // Second Wind's added hands with a timed price are priced from the day
    // each comes: with a price that discounts every card to the days left
    // then, each is today's hand discounted, dealt as the trainings after it
    // allow; one whose cards keep their value then (it lies in the later
    // days) gives more.
    #[test]
    fn second_wind_prices_its_hands_from_the_day_they_come() {
        let ctx = Context::default();
        let e = RulesEmployee {
            potential_left: 3.0,
            trainings_per_day: 1.0,
            retire_in_days: Some(20.0),
            ..RulesEmployee::default()
        };
        let now = |c: &Card| -> Result<Option<f64>, ()> {
            Ok(card_value(&e, c, &ctx, 0.0, &Memo::default()))
        };
        let late = |c: &Card, _: Dealt| now(c);
        let value = |price: &Price<()>| {
            second_wind_value(&e, 2.0, &ctx, 1.0, price, &Memo::default()).unwrap()
        };
        let given = value(&Price::Given(&now));
        assert!(given > 0.0);
        assert!(value(&Price::Timed(&late)) > given + 1.0);
        // Each hand is today's discounted, dealt as the trainings after it
        // allow: the fourth, with a fifth after it, holds Double down and
        // Cram; the fifth, the last, is dealt with none left, so neither.
        let even = |c: &Card, d: Dealt| -> Result<Option<f64>, Stopped> {
            Ok(now(c).unwrap().map(|v| later_value(&e, c, v, d.at)))
        };
        let (without, with) =
            (trainings_taken(3.0, 0.0, 20.0, &[]), trainings_taken(5.0, 0.0, 20.0, &[]));
        let memo = Memo::default();
        let hands = later_hands_from(
            &e,
            &ctx,
            &Quote::Timed(&even, Dealt::default()),
            1.0,
            &memo,
            (&without, &with),
            (0.0, 2.0),
        );
        let hands = hands.ok().unwrap();
        let now = |c: &Card| -> Result<Option<f64>, Stopped> { Ok(now(c).unwrap()) };
        let today = |e: &RulesEmployee| {
            later_training(e, &ctx, &Quote::Given(&now), 1.0, &memo, false).ok().unwrap()
        };
        let last = RulesEmployee { potential_left: 0.0, ..e.clone() };
        assert_eq!(&hands[..3], &[0.0; 3]);
        close(hands[3], today(&e).on(&e, 4.0));
        close(hands[4], today(&last).on(&e, 5.0));
        assert!((today(&last).value - today(&e).value).abs() > 1e-6);
        // A sixth that follows the fifth half the time: the fifth is half
        // of each, the sixth dealt with none left.
        let mut more = with.clone();
        more.push(Later { taken: 0.5, ..Later::default() });
        let hands = later_hands_from(
            &e,
            &ctx,
            &Quote::Timed(&even, Dealt::default()),
            1.0,
            &memo,
            (&without, &more),
            (0.0, 2.0),
        );
        let hands = hands.ok().unwrap();
        close(hands[4], today(&e).plus(today(&last)).scaled(0.5).on(&e, 5.0));
        close(hands[5], today(&last).on(&e, 6.0));
    }

    // A +3 Second Wind with one training left, and later trainings past its
    // own a later Second Wind may add: each of its own three is dealt after
    // those it added before it (none, one, two), on top of the training
    // left; a later one's comes after the path's trainings only.
    #[test]
    fn second_winds_own_hands_come_after_the_ones_it_added() {
        let ctx = Context::default();
        let e = RulesEmployee {
            potential_left: 1.0,
            trainings_per_day: 1.0,
            retire_in_days: Some(20.0),
            ..RulesEmployee::default()
        };
        let seen = RefCell::new(Vec::new());
        let price = |c: &Card, d: Dealt| -> Result<Option<f64>, Stopped> {
            seen.borrow_mut().push((d.at, d.added.to_vec()));
            Ok(card_value(&e, c, &ctx, 0.0, &Memo::default()))
        };
        let without = trainings_taken(1.0, 0.0, 20.0, &[]);
        let mut with = trainings_taken(4.0, 0.0, 20.0, &[]);
        with.push(Later { taken: 0.5, ..Later::default() });
        let memo = Memo::default();
        let quote = Quote::Timed(&price, Dealt::default());
        let hands = later_hands_from(&e, &ctx, &quote, 1.0, &memo, (&without, &with), (0.0, 3.0));
        assert_eq!(hands.ok().unwrap().len(), 5);
        let mut added: Vec<(f64, Vec<f64>)> = seen.into_inner();
        added.dedup();
        assert_eq!(
            added,
            vec![
                (2.0, vec![0.0]),
                (3.0, vec![0.0, 1.0]),
                (4.0, vec![0.0, 1.0, 1.0]),
                (5.0, vec![]),
            ]
        );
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

    // A Cram takes the last training left: its stat is valued on the
    // employee with one training fewer, less that training. With one left,
    // a Luck Cram makes no later hand rarer: it is worth its toolboxes.
    #[test]
    fn a_cram_values_its_stat_without_the_training_it_takes() {
        let e = |left: f64| RulesEmployee {
            potential_left: left,
            potential_max: Some(CFG.potential_max_cap),
            age: CFG.retire_age - 40.0,
            production: 2.0,
            responsibility: 3.0,
            ..reported(5.0)
        };
        let ctx = Context { toolbox_value: 100.0, ..Context::default() };
        for stat in [Stat::Luck, Stat::Production] {
            let cram = Card { stat: Some(stat), delta: 3.0, ..Card::new(Kind::Cram) };
            let drill = Card::drill(stat, 3.0);
            for left in [1.0, 2.0] {
                let memo = Memo::default();
                let value = card_value(&e(left), &cram, &ctx, 1.0, &memo).unwrap();
                let cost = model_only(cram_cost(&e(left), &ctx, 1.0, &Price::Model, &memo));
                let after = RulesEmployee {
                    potential_left: left - 1.0,
                    potential_max: Some(CFG.potential_max_cap - 1.0),
                    ..e(left)
                };
                let gain = card_value(&after, &drill, &ctx, 1.0, &Memo::default()).unwrap();
                close(value + cost, gain);
                if left == 1.0 {
                    let today = Context { future_training: false, ..ctx.clone() };
                    let direct = card_value(&after, &drill, &today, 1.0, &Memo::default());
                    close(gain, direct.unwrap());
                }
            }
        }
    }

    // The training a Cram takes is the last. With one left, that is the
    // last hand: dealt to the employee the Cram leaves, no Cram or Double
    // down in it, its cards valued with nothing after them. With more left,
    // a later hand as dealt now stands for it.
    #[test]
    fn a_cram_with_one_left_costs_the_last_hand() {
        let ctx = Context { toolbox_value: 100.0, ..Context::default() };
        for left in [1.0, 2.0, 4.0] {
            let e = RulesEmployee {
                potential_left: left,
                potential_max: Some(CFG.potential_max_cap),
                age: CFG.retire_age - 40.0,
                production: 2.0,
                responsibility: 3.0,
                ..reported(5.0)
            };
            let memo = Memo::default();
            let cost = model_only(cram_cost(&e, &ctx, 1.0, &Price::Model, &memo));
            let after = RulesEmployee {
                potential_left: left - 1.0,
                potential_max: Some(CFG.potential_max_cap - 1.0),
                ..e.clone()
            };
            let hand = |x: &RulesEmployee| {
                model_only(training_outlook(x, &ctx, &Price::Model, 0.0, &Memo::default())).worth()
            };
            let until = left / e.trainings_per_day;
            let dealt = if left == 1.0 { &after } else { &e };
            close(cost, hand(dealt).on(&e, until) - energy_on(&ctx.energy, until));
            assert_eq!(cram_leaves_none(&e), left == 1.0);
            let pool = model_only(card_pool(&after, &ctx, &Price::Model, 0.0, &Memo::default()));
            let holds = |k: Kind| pool.0.iter().flatten().any(|c| c.card.kind == k);
            assert_eq!(holds(Kind::Cram), left > 1.0);
            assert_eq!(holds(Kind::DoubleDown), left > 1.0);
        }
    }

    #[test]
    fn a_cram_opens_room_under_the_cap() {
        let ctx = Context { toolbox_value: 100.0, ..Context::default() };
        let at = |max: f64, left: f64| RulesEmployee {
            potential_left: left,
            potential_max: Some(max),
            age: CFG.retire_age - 40.0,
            production: 2.0,
            responsibility: 3.0,
            ..reported(5.0)
        };
        let room = |e: &RulesEmployee| cram_room(e, &ctx, 1.0, &Memo::default());
        // No room to open at the cap, nor without a known maximum; no later
        // hand to deal a Second Wind where the Cram leaves no training.
        assert_eq!(room(&at(CFG.potential_max_cap, 4.0)), 0.0);
        assert_eq!(room(&RulesEmployee { potential_max: None, ..at(13.0, 4.0) }), 0.0);
        assert_eq!(room(&at(13.0, 1.0)), 0.0);
        // Below it, the hands the room opens, more with more trainings left.
        let (r14, r13) = (room(&at(14.0, 4.0)), room(&at(13.0, 4.0)));
        assert!(r14 > 0.0 && r13 > 0.0, "{r14} {r13}");
        assert!(room(&at(13.0, 8.0)) > room(&at(13.0, 2.0)));
        // A Cram is its drill on the employee it leaves, less the training
        // it takes, plus that room.
        let e = at(13.0, 4.0);
        let memo = Memo::default();
        let cram = Card { stat: Some(Stat::Production), delta: 3.0, ..Card::new(Kind::Cram) };
        let (after, after_memo) = crammed(&e, &memo);
        let drill = card_value(&after, &Card::drill(Stat::Production, 3.0), &ctx, 1.0, after_memo);
        let cost = model_only(cram_cost(&e, &ctx, 1.0, &Price::Model, &memo));
        close(card_value(&e, &cram, &ctx, 1.0, &memo).unwrap(), drill.unwrap() - cost + r13);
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

    /// The value of the Health kick in the later pool after `gained`.
    fn later_kick(e: &RulesEmployee, gained: &[Trait], ctx: &Context) -> f64 {
        let traits: Vec<Held> =
            gained.iter().map(|&t| Held { code: Code::Known(t), arg: None }).collect();
        let pool = after_pool(e, 0.0, &traits, ctx, &Memo::default());
        let kick = pool.0.iter().flatten().find(|c| c.card.kind == Kind::HealthKick);
        kick.expect("a Health kick in the later pool").value
    }

    // A later Health kick's day is counted at the hourly profit the report
    // gives, which leaves out a trait gained since: the kick adds what the
    // trait earns with it over without it.
    #[test]
    fn a_later_health_kick_counts_a_trait_gained() {
        let e = RulesEmployee {
            retire_in_days: Some(20.0),
            potential_left: 2.0,
            traits: Some(Rc::from([])),
            ..RulesEmployee::default()
        };
        let ctx = Context::default();
        let patriot = |e: &RulesEmployee| {
            trait_value(&Code::Known(Trait::Patriot), e, &ctx, None, true).value.unwrap()
        };
        let kicked = RulesEmployee { age: e.age - 1.0, retire_in_days: Some(21.0), ..e.clone() };
        let day = patriot(&kicked) - patriot(&e);
        assert!(day > 0.0);
        let gain = later_kick(&e, &[Trait::Patriot], &ctx) - later_kick(&e, &[], &ctx);
        assert!((gain - day).abs() < 1e-9, "{gain} against {day}");
    }

    // A Recruiter gained scouts on the day a later Health kick adds: the
    // seats the other Recruiters leave over that day, as the context gives
    // them.
    #[test]
    fn a_later_health_kick_counts_a_recruiters_seats() {
        let e = RulesEmployee {
            retire_in_days: Some(20.0),
            potential_left: 2.0,
            traits: Some(Rc::from([])),
            ..RulesEmployee::default()
        };
        let ctx = Context {
            recruiter_value: Some(50.0),
            recruiter_kick: Some(7.0),
            ..Context::default()
        };
        let gain = later_kick(&e, &[Trait::Recruiter], &ctx) - later_kick(&e, &[], &ctx);
        assert!((gain - 7.0).abs() < 1e-9, "{gain}");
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
        let gain = |later: &Pool, now: &Pool| {
            let dealt = |pool: &Pool, luck| reroll_worth(pool, luck, ctx.management, false);
            dealt(later, luck + delta).minus(dealt(now, luck))
        };
        // The last hand is dealt without Cram and Double down: a later Cram
        // makes an earlier hand the last.
        let last = gain(&without_crams(&later), &without_crams(&now));
        let gain = gain(&later, &now);
        // Each training left that is taken, less the Crams of later hands.
        let taken = later_trainings(e, &ctx, &Memo::default());
        assert_eq!(taken.len(), e.potential_left as usize);
        (1..=taken.len())
            .map(|k| {
                let share = last_share(&taken, k - 1);
                let gain = gain.scaled(1.0 - share).plus(last.scaled(share));
                taken[k - 1].hand() * gain.on(e, k as f64 / e.trainings_per_day)
            })
            .sum()
    }

    // Twenty days left, the first ten away. Of a hand worth 30, taken at
    // day 15: 12 is worked for, half of whose ten days are gone; 8 reaches
    // the coworkers on all twenty, five of which are left; a Health kick's
    // 10 come at the end.
    #[test]
    fn a_later_day_takes_from_each_part_of_a_hand_in_its_own_way() {
        let e = RulesEmployee {
            retire_in_days: Some(20.0),
            away_hours: 240.0,
            ..RulesEmployee::default()
        };
        let hand = Worth { value: 30.0, apart: Apart { team: 8.0, whole: 10.0 } };
        close(hand.on(&e, 0.0), 30.0);
        close(hand.on(&e, 5.0), 12.0 + 6.0 + 10.0);
        close(hand.on(&e, 15.0), 6.0 + 2.0 + 10.0);
        assert_eq!(hand.on(&e, 20.0), 0.0);
    }

    // The part of a hand's value set apart is what it moves by as that part
    // of its cards does.
    #[test]
    fn a_hands_parts_are_its_cards_at_their_chance_to_be_the_best() {
        let ctx = Context::default();
        let e = RulesEmployee { age: CFG.retire_age - 10.0, production: 5.0, ..reported(5.0) };
        let memo = Memo::default();
        let pool = later_pool(&e, &ctx, &memo);
        let grown = |by: f64| {
            let mut pool = (*pool).clone();
            for c in pool.0.iter_mut().flatten().filter(|c| c.card.kind == Kind::HealthKick) {
                assert!(c.value > 0.0 && c.apart == Apart { team: 0.0, whole: c.value });
                c.value *= 1.0 + by;
            }
            reroll_values(&pool, 5.0, 10.0, false, [true, true])
        };
        for (now, more) in grown(0.0).into_iter().zip(grown(1e-6)) {
            assert!(now.apart.whole > 0.0);
            let moved = (more.value - now.value) / 1e-6;
            assert!((moved - now.apart.whole).abs() < 1e-4 * moved, "{moved} {now:?}");
        }
        let grown = |by: f64| {
            let price = |c: &Card| {
                let v = card_value(&e, c, &ctx, 0.0, &memo);
                Ok(v.map(|v| if c.kind == Kind::HealthKick { v * (1.0 + by) } else { v }))
            };
            model_only(training_outlook(&e, &ctx, &Price::Given(&price), 0.0, &memo))
        };
        let (o, more) = (grown(0.0), grown(1e-6));
        let moved = (more.value - o.value) / 1e-6;
        assert!((moved - o.apart.whole).abs() < 1e-4 * moved, "{moved} {:?}", o.apart);
    }

    // What a trait does for the coworkers goes on while its holder is away:
    // the coworkers' part of a habit in a later hand is what they gain from
    // it over all the days left.
    #[test]
    fn the_coworkers_part_of_a_later_habit_is_counted_apart_while_away() {
        let situation = Rc::new(Situation { coworkers: 3.0, ..Situation::default() });
        let ctx = Context { situation, coworker_output: Some(2.0), ..Context::default() };
        let of = |away: f64, t: Trait| {
            let e = RulesEmployee {
                retire_in_days: Some(20.0),
                away_hours: away * 24.0,
                production: 5.0,
                ..reported(5.0)
            };
            let pool = later_pool(&e, &ctx, &Memo::default());
            let card = Card::with_code(Kind::Habit, Code::Known(t));
            let habit = pool.0[3].iter().find(|c| c.card == card).unwrap().clone();
            habit.taken()
        };
        // A Foreman does something for the coworkers alone, a Quick study
        // for themselves alone.
        let foreman = of(10.0, Trait::Foreman);
        assert!(foreman.value > 0.0);
        close(foreman.apart.team, foreman.value);
        close(of(15.0, Trait::Foreman).apart.team, foreman.value);
        assert_eq!(of(10.0, Trait::QuickStudy).apart, Apart::default());
        // At work, coming later takes from all of it alike.
        assert_eq!(of(0.0, Trait::Foreman).apart, Apart::default());
    }

    fn reported(luck: f64) -> RulesEmployee {
        RulesEmployee {
            luck: luck - 3.0,
            training_luck: Some(luck),
            potential_left: 4.0,
            ..RulesEmployee::default()
        }
    }

    // The later hands' path cards at the values card pricing gives (its
    // quotes where the subject stays). Given none, or given their own
    // values, the later hands are the rules'; given other values, a Luck
    // gain's rarer hands are valued with those. The rules' own value stays
    // as it was.
    #[test]
    fn later_hands_take_the_path_cards_given() {
        let e = reported(5.0);
        let (ctx, memo) = (Context::default(), Memo::default());
        let rules = later_hands_value(&e, 2.0, None, &ctx, &memo, None);
        let given = |by: f64| {
            let cards: Vec<(Card, f64)> = later_pool(&e, &ctx, &memo)
                .0
                .iter()
                .flatten()
                .filter(|c| on_the_path(&c.card))
                .map(|c| (c.card.clone(), by * c.value))
                .collect();
            assert!(!cards.is_empty());
            later_hands_value(&e, 2.0, None, &ctx, &memo, Some(&Stays::new(cards)))
        };
        let none = Stays::new(Vec::new());
        close(later_hands_value(&e, 2.0, None, &ctx, &memo, Some(&none)), rules);
        close(given(1.0), rules);
        let doubled = given(2.0);
        assert!((doubled - rules).abs() > 1.0, "{doubled} against {rules}");
        close(later_hands_value(&e, 2.0, None, &ctx, &memo, None), rules);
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
        // Reported Luck 5, their own 3: one point on 35%, about a thirtieth
        // more of each later Long shot's value.
        let e = RulesEmployee { luck: 3.0, ..reported(5.0) };
        let value = future_luck_value(&e, 1.0, &Context::default(), &Memo::default());
        close(value, luck_gain_with_long_shots(&e, 1.0, 0.36 / 0.35));
        let rarity_only = luck_gain_with_long_shots(&e, 1.0, 1.0);
        assert!(value > rarity_only, "{value} against {rarity_only}");
    }

    #[test]
    fn a_luck_gain_to_three_opens_retrain_out_of_luck() {
        // Their own Luck 2 (reported 5): Retrain out of Luck needs 3, so
        // the point also deals it in the later hands.
        let retrains = |p: &Pool| {
            p.0.iter()
                .flatten()
                .filter(|c| c.card.kind == Kind::Retrain && c.card.stat == Some(Stat::Luck))
                .count()
        };
        let ctx = Context { future_training: true, ..Context::default() };
        let two = reported(5.0);
        let memo = Memo::default();
        assert_eq!(retrains(&later_pool(&two, &ctx, &memo)), 0);
        assert!(retrains(&after_pool(&two, 1.0, two.traits(), &ctx, &memo)) > 0);
        let three = RulesEmployee { luck: 3.0, ..two.clone() };
        let opened = future_luck_value(&two, 1.0, &ctx, &Memo::default());
        let open = future_luck_value(&three, 1.0, &ctx, &Memo::default());
        assert!(opened > open, "{opened} against {open}");
    }

    #[test]
    fn a_trait_that_rules_out_a_habit_takes_it_from_later_hands() {
        // Lucky Charm rules out Loner and Talks to Machines.
        let ctx = Context { future_training: true, ..Context::default() };
        let e = RulesEmployee { potential_left: 4.0, ..lucky(&[]) };
        let memo = Memo::default();
        let habit = |p: &Pool, t: Trait| {
            p.0.iter()
                .flatten()
                .any(|c| c.card.kind == Kind::Habit && c.card.code == Some(Code::Known(t)))
        };
        let charm = [Held { code: Code::Known(Trait::LuckyCharm), arg: None }];
        let now = later_pool(&e, &ctx, &memo);
        let after = after_pool(&e, 0.0, &charm, &ctx, &memo);
        for t in [Trait::Loner, Trait::TalksToMachines] {
            assert!(habit(&now, t) && !habit(&after, t));
        }
        assert!(habit(&now, Trait::LuckyCharm) && !habit(&after, Trait::LuckyCharm));
    }

    #[test]
    fn a_bad_trait_gained_adds_its_rehab_to_the_cards_later_hands() {
        // Cut corners' Greedy: Modest leaves the later hands, Greedy's Rehab
        // joins the Rare ones at what holding Greedy costs, and the other
        // cards keep their value. The Train tab's cards count that
        // (`dealt_traits`); the rules' own values leave it out.
        let ctx = Context { future_training: true, ..Context::default() };
        let e = RulesEmployee { potential_left: 4.0, ..lucky(&[]) };
        let memo = Memo::default();
        let card = Card {
            stat: Some(Stat::Production),
            delta: CFG.cards.cut_corners_gain,
            code: Some(Code::Known(Trait::Greedy)),
            ..Card::new(Kind::CutCorners)
        };
        let o = card_outcomes(&e, &card, &ctx).remove(0);
        assert!(later_traits(&card, &o).is_none());
        let traits = dealt_traits(&card, &o).unwrap();
        let now = later_pool(&e, &ctx, &memo);
        let after = after_pool(&e, 0.0, traits, &ctx, &memo);
        let find = |p: &Pool, kind: Kind, t: Trait| {
            p.0.iter()
                .flatten()
                .find(|c| c.card.kind == kind && c.card.code == Some(Code::Known(t)))
                .map(|c| c.value)
        };
        assert!(find(&now, Kind::Habit, Trait::Modest).is_some());
        assert!(find(&after, Kind::Habit, Trait::Modest).is_none());
        let cost = gained_trait(&Code::Known(Trait::Greedy), &e, &ctx, Some(&memo)).unwrap();
        assert!(cost < 0.0, "Greedy costs {cost}");
        let rehab = after.0[2].iter().find(|c| c.card.kind == Kind::Rehab).unwrap();
        close(rehab.value, -cost);
        for (cards, before) in after.0.iter().zip(now.0.iter()) {
            for c in cards.iter().filter(|c| c.card.kind != Kind::Rehab) {
                close(c.value, before.iter().find(|b| b.card == c.card).unwrap().value);
            }
        }
        assert!(later_hands_value(&e, 0.0, Some(traits), &ctx, &memo, None) != 0.0);
    }

    #[test]
    fn the_paths_cards_keep_their_value_after_a_luck_gain() {
        // Reported Luck 9: the path's cards are worth what they are now in
        // the later hands, their Long shots at 40% against 39%.
        let ctx = Context { future_training: true, ..Context::default() };
        let e = reported(9.0);
        let memo = Memo::default();
        let now = later_pool(&e, &ctx, &memo);
        let after = after_pool(&e, 1.0, e.traits(), &ctx, &memo);
        let mut seen = 0;
        for (cards, before) in after.0.iter().zip(now.0.iter()) {
            for c in cards.iter().filter(|c| on_the_path(&c.card)) {
                let b = before.iter().find(|b| b.card == c.card).unwrap();
                let scale = if c.card.kind == Kind::LongShot { 0.40 / 0.39 } else { 1.0 };
                close(c.value, b.value * scale);
                seen += 1;
            }
        }
        assert!(seen > 0);
    }

    #[test]
    fn two_traits_gained_add_up_each_ones_change() {
        let card = |delta: f64| Card::drill(Stat::Production, delta);
        let pool = |cards: &[(f64, f64)]| {
            let mut p = Pool::default();
            p.0[0] = cards.iter().map(|&(d, value)| PoolCard::new(card(d), value)).collect();
            p
        };
        let now = pool(&[(1.0, 1.0), (2.0, 2.0), (3.0, 3.0)]);
        // One rules the second card out and adds 0.5 to the first; the
        // other adds 1 to the first and the third.
        let one = Rc::new(pool(&[(1.0, 1.5), (3.0, 3.0)]));
        let other = Rc::new(pool(&[(1.0, 2.0), (2.0, 2.0), (3.0, 4.0)]));
        let both = combined_pool(&now, &[one, other]);
        assert!(both == pool(&[(1.0, 2.5), (3.0, 4.0)]));
    }

    /// Luck 6 (reported 9), 4 trainings left with room for Second Winds,
    /// 40 years to work: the later hands and the path both count.
    fn wild(left: f64) -> RulesEmployee {
        RulesEmployee {
            production: 2.0,
            responsibility: 3.0,
            potential_left: left,
            potential_max: Some(6.0),
            age: CFG.retire_age - 40.0,
            traits: Some(Rc::from([])),
            ..reported(9.0)
        }
    }

    /// Wild Card's traits and +2 stats as they are now, each a third.
    fn wild_now(e: &RulesEmployee, ctx: &Context, memo: &Memo) -> f64 {
        let gender = ctx.situation.gender.as_deref();
        let pool = eligible_traits(&codes_of(e.traits()), gender, &ALL_POLARITIES);
        let traits = pool
            .iter()
            .map(|&t| gained_trait(&Code::Known(t), e, ctx, Some(memo)).unwrap_or(0.0))
            .sum::<f64>()
            / pool.len() as f64;
        let stats = Stat::ALL
            .iter()
            .map(|&s| {
                let drill = Card::drill(s, CFG.wild_card_stat_gain);
                let shift = card_shift(e, &drill, ctx, Some(memo)).unwrap_or(0.0);
                null_as_zero(stat_or_trait_value(e, &drill, ctx, memo)) + shift
            })
            .sum::<f64>()
            / 3.0;
        traits + stats
    }

    // Wild Card is its outcomes' average: each trait and stat as they are
    // now, what the outcome's Luck and trait do to the later hands, and the
    // path's share at its end, each counted once.
    #[test]
    fn wild_card_counts_its_later_hands_and_path_once() {
        let card = Card::new(Kind::WildCard);
        let check = |e: &RulesEmployee, ctx: &Context| {
            let memo = Memo::default();
            let value = card_value(e, &card, ctx, 1.0, &memo).unwrap();
            let mut expected = wild_now(e, ctx, &memo);
            if ctx.future_training && e.potential_left > 0.0 {
                for o in card_outcomes(e, &card, ctx) {
                    let delta = o.next.luck - e.luck;
                    expected += o.probability
                        * later_hands_value(e, delta, later_traits(&card, &o), ctx, &memo, None);
                }
            }
            let end = path_end(e, ctx, &memo);
            if let Some(end) = &end {
                expected += end.weight
                    * (wild_now(&end.employee, ctx, &end.memo) - wild_now(e, ctx, &memo));
            }
            close(value, expected);
            end.is_some()
        };
        let ctx = Context::default();
        assert!(check(&wild(4.0), &ctx), "a path to count");
        assert!(!check(&wild(0.0), &ctx));
        assert!(!check(&wild(4.0), &Context { future_training: false, ..ctx.clone() }));
    }

    // At the path's end a card is valued with no later trainings after it
    // (`later_trainings` there counts no Second Winds): a Wild Card or a
    // drill valued there prices no later hands.
    #[test]
    fn the_path_end_prices_no_later_hands() {
        let (e, ctx, memo) = (wild(4.0), Context::default(), Memo::default());
        let end = path_end(&e, &ctx, &memo).unwrap();
        card_value(&e, &Card::new(Kind::WildCard), &ctx, 1.0, &memo).unwrap();
        for stat in Stat::ALL {
            card_value(&e, &Card::drill(stat, CFG.wild_card_stat_gain), &ctx, 1.0, &memo);
        }
        assert!(end.memo.later_gains.borrow().is_empty());
        assert!(end.memo.later_taken.get().is_none());
    }

    // The model's own pool prices a Habit as `card_value` does, and Two new
    // habits as its two Habits added: a Salvager makes the later Luck drills
    // find toolboxes where the storage is full, and the later trainings'
    // path counts. Without later trainings that is the trait's value.
    #[test]
    fn the_model_pool_prices_habits_as_card_value_does() {
        let e = RulesEmployee { potential_left: 4.0, ..lucky(&[]) };
        let full = Context { future_training: true, ..loot_context(true) };
        let entry = |pool: &Pool, c: &Card| {
            pool.0.iter().flatten().find(|x| x.card == *c).map(|x| x.value).unwrap()
        };
        let salvager = Card::with_code(Kind::Habit, Code::Known(Trait::Salvager));
        // A pair with Salvager in it.
        let pair = model_only(card_pool(&e, &full, &Price::Model, 1.0, &Memo::default())).0[4]
            .iter()
            .find(|x| {
                x.card.kind == Kind::HabitPair
                    && x.card.codes.as_deref().unwrap().contains(&Code::Known(Trait::Salvager))
            })
            .unwrap()
            .card
            .clone();
        for (e, ctx) in [
            (e.clone(), full.clone()),
            (e.clone(), Context { future_training: false, ..full.clone() }),
            (RulesEmployee { potential_left: 0.0, ..e.clone() }, full.clone()),
        ] {
            let memo = Memo::default();
            let pool = model_only(card_pool(&e, &ctx, &Price::Model, 1.0, &memo));
            let habit = |c: &Code| {
                let card = Card::with_code(Kind::Habit, c.clone());
                null_as_zero(card_value(&e, &card, &ctx, 1.0, &memo))
            };
            close(entry(&pool, &salvager), habit(&Code::Known(Trait::Salvager)));
            let [a, b] = pair.codes.as_deref().unwrap() else { unreachable!() };
            close(entry(&pool, &pair), habit(a) + habit(b));
        }
        let memo = Memo::default();
        let direct = gained_trait(&Code::Known(Trait::Salvager), &e, &full, Some(&memo)).unwrap();
        let pool = model_only(card_pool(&e, &full, &Price::Model, 1.0, &memo));
        assert!(entry(&pool, &salvager) > direct, "the later Luck drills count");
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

    /// Beside a coworker with Lucky Charm and one paid more, with no model.
    fn among_coworkers() -> Context {
        let paid_more = Peer {
            production: 6.0,
            wage_pp: Some(2.0),
            model: None,
            situation: None,
            is_self: false,
            female: None,
        };
        let ctx = beside(&[coworker(4.0, Some(5.0), &[Trait::LuckyCharm]), paid_more], false);
        Context { future_training: true, ..ctx }
    }

    // A trait's value never reads the potential, which lets the training
    // outlooks at several potentials share gained traits' values
    // (`sharing_traits`). A trait that comes to read it must not be shared.
    #[test]
    fn a_traits_value_never_reads_the_potential() {
        let ctx = among_coworkers();
        let base = RulesEmployee {
            production: 4.0,
            luck: 3.0,
            age: 28.0,
            traits: Some(Rc::from([])),
            ..RulesEmployee::default()
        };
        for &t in TRAITS {
            let code = Code::Known(t);
            let bits = |e: &RulesEmployee| {
                trait_value(&code, e, &ctx, None, false).value.map(f64::to_bits)
            };
            let want = bits(&base);
            for (left, max) in [(0.0, None), (1.0, Some(5.0)), (7.0, Some(8.0)), (12.0, Some(15.0))]
            {
                let e = RulesEmployee { potential_left: left, potential_max: max, ..base.clone() };
                assert_eq!(bits(&e), want, "{} at potential {left} of {max:?}", t.code());
            }
        }
    }

    // One employee's outlooks at two potentials, worked out sharing gained
    // traits' values, are the ones worked out apart, to the bit.
    #[test]
    fn shared_trait_values_change_no_outlook() {
        let ctx = among_coworkers();
        let hire = RulesEmployee {
            production: 3.0,
            age: 31.0,
            trainings_per_day: 1.0,
            traits: Some(Rc::from([])),
            ..RulesEmployee::default()
        };
        let at = |k: f64| RulesEmployee {
            potential_left: k - 1.0,
            potential_max: Some(k),
            ..hire.clone()
        };
        let outlook = |k: f64| {
            model_only(training_outlook(&at(k), &ctx, &Price::Model, 1.0, &Memo::default())).value
        };
        let apart = [outlook(5.0), outlook(8.0)].map(f64::to_bits);
        let shared = Rc::new(SharedTraits::default());
        let low = sharing_traits(&shared, || outlook(5.0));
        let kept = shared.0.borrow().values().map(Vec::len).sum::<usize>();
        let high = sharing_traits(&shared, || outlook(8.0));
        let both = shared.0.borrow().values().map(Vec::len).sum::<usize>();
        assert!(
            kept > 0 && both < 2 * kept,
            "the second outlook takes kept values: {kept}, {both}"
        );
        assert_eq!([low, high].map(f64::to_bits), apart);
    }
}
