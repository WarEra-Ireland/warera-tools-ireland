//! Recruiting: a typed-in candidate (`candidateValue`) and a paid hand of
//! candidates (`freshSetValue`, or keep.rs' hands with their coworkers read
//! natively; the newcomer's own tables are built a few steps at a time for
//! the keep session's `prepare`).
//!
//! A hand deals each candidate a rarity (the owner's Management moves the
//! odds), which sets their stat points, potential and whether their trait
//! can be a negative one. The card shows all of it, so the pick sees each
//! candidate's whole value.

use crate::cfg::{CFG, CandidateTier, Range, Rarity};
use crate::model::{Code, Context, RulesEmployee, known};
use crate::rules::{
    Memo, Price, SharedTraits, call_js_function, gender_name, hire_production, hourly_loot,
    hourly_profit, hours_left, model_only, potential_value, rolled_traits, sharing_traits,
    training_outlook, trait_value, working_days,
};
use crate::sort::{sort_list, sort_places};
use crate::traits::{Polarity, TRAITS, Trait};
use serde::de::{self, Deserializer, Visitor};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::rc::Rc;
use wasm_bindgen::JsValue;

/// What a candidate card can show.
pub struct Hire;
impl Hire {
    pub const MIN_STAT: f64 = 1.0;
    /// The most a stat starts at: a Legendary's most points with the other
    /// two stats at their least.
    pub const MAX_STAT: f64 = CFG.recruiting.tiers[4].stat_points.max - 2.0 * Hire::MIN_STAT;
    pub const MIN_AGE: f64 = 18.0;
    pub const MAX_AGE: f64 = 45.0;
    /// The stats of the hire the tables price traits and trainings on.
    pub const AVERAGE_STAT: f64 = 2.5;
}
/// How many hiring ages there are.
const AGE_COUNT: usize = (Hire::MAX_AGE - Hire::MIN_AGE + 1.0) as usize;
/// Tables by stat run from 0 to `Hire::MAX_STAT`.
pub const STAT_COUNT: usize = Hire::MAX_STAT as usize + 1;
/// The most potential any rarity deals.
const MAX_POTENTIAL: usize = {
    let tiers = &CFG.recruiting.tiers;
    let (mut i, mut most) = (0, 0.0);
    while i < tiers.len() {
        if tiers[i].potential.max > most {
            most = tiers[i].potential.max;
        }
        i += 1;
    }
    most as usize
};

/// The rarity odds of a dealt candidate at `management` levels, in
/// `Rarity::ALL` order: each level moves `management_shift` from Common to
/// the rarer ones, Common going no lower than 0.
pub fn candidate_odds(management: f64) -> [f64; 5] {
    let r = &CFG.recruiting;
    let (w, s) = (&r.weights, &r.management_shift);
    let m = management.max(0.0);
    let moved = (s.uncommon + s.rare + s.epic + s.legendary) * m;
    let weights = [
        (w.common - moved).max(0.0),
        w.uncommon + s.uncommon * m,
        w.rare + s.rare * m,
        w.epic + s.epic * m,
        w.legendary + s.legendary * m,
    ];
    let total = weights.iter().fold(0.0, |a, w| a + w);
    weights.map(|w| w / total)
}

/// The odds of each rarity for a typed candidate: theirs when known, a
/// dealt candidate's at `management` levels otherwise.
fn rarity_mix(rarity: Option<Rarity>, management: f64) -> [f64; 5] {
    match rarity {
        Some(r) => {
            let mut mix = [0.0; 5];
            mix[r as usize] = 1.0;
            mix
        }
        None => candidate_odds(management),
    }
}
/// A stat's average over the rarities' odds: the least, plus a third of the
/// points beyond the three stats' least.
fn average_stat(mix: &[f64; 5]) -> f64 {
    let points = mix
        .iter()
        .zip(&CFG.recruiting.tiers)
        .fold(0.0, |a, (p, t)| a + p * (t.stat_points.min + t.stat_points.max) / 2.0);
    Hire::MIN_STAT + (points - 3.0 * Hire::MIN_STAT) / 3.0
}
/// The chance of each potential, 0 to `MAX_POTENTIAL`, over the rarities'
/// odds: each rarity's range evenly.
fn potential_odds(mix: &[f64; 5]) -> [f64; MAX_POTENTIAL + 1] {
    let mut odds = [0.0; MAX_POTENTIAL + 1];
    for (p, tier) in mix.iter().zip(&CFG.recruiting.tiers) {
        let Range { min, max } = tier.potential;
        for chance in &mut odds[min as usize..=max as usize] {
            *chance += p / (max - min + 1.0);
        }
    }
    odds
}
/// The chance that a candidate of these odds can have a negative trait.
fn negatives_allowed(mix: &[f64; 5]) -> f64 {
    mix.iter()
        .zip(&CFG.recruiting.tiers)
        .fold(0.0, |a, (p, t)| if t.negative_traits { a + p } else { a })
}
fn is_negative(t: Trait) -> bool {
    t.rule().polarity == Polarity::Negative
}

/// The wage multiplier of a trait: Greedy's and Modest's, 1 for the rest.
fn wage_multiplier(trait_id: Trait) -> f64 {
    match trait_id {
        Trait::Greedy => 1.2,
        Trait::Modest => 0.85,
        _ => 1.0,
    }
}
/// Whether a trait is all in the wage multiplier (Greedy and Modest).
fn in_wage_multiplier(trait_id: Trait) -> bool {
    matches!(trait_id, Trait::Greedy | Trait::Modest)
}
/// A hire's happiness: neutral 50, +3 a point of Responsibility, less the
/// company's lasting losses, within 0 to 100.
fn hire_happiness(responsibility: f64, loss: f64) -> f64 {
    (50.0 + CFG.responsibility_happiness * responsibility - loss).clamp(0.0, CFG.happiness_max)
}
fn with_happiness(bonus: f64, happiness: f64) -> f64 {
    bonus + (happiness - 50.0) / 100.0
}

/// A typed-in candidate: `{ age, gender, wagePP, expectation, production,
/// responsibility, luck, potential, trait, traitArg, rarity }`. The age
/// must be known (an input error otherwise); either wage reading will do
/// (`wagePP`, the hourly wage over the PP's value, or `expectation`, the
/// card's wage against the market). What is left out is a dealt
/// candidate's average at the rarity (`"common"` to `"legendary"`), or over
/// the rarities when that is left out too.
#[derive(Deserialize)]
#[serde(try_from = "CandidateInput")]
pub struct Candidate {
    pub age: f64,
    pub female: bool,
    pub wage_pp: Option<f64>,
    pub expectation: Option<f64>,
    pub production: Option<f64>,
    pub responsibility: Option<f64>,
    pub luck: Option<f64>,
    pub potential: Option<f64>,
    pub trait_code: Option<Code>,
    pub trait_arg: Option<Rc<str>>,
    pub rarity: Option<Rarity>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CandidateInput {
    age: Option<f64>,
    gender: Option<String>,
    #[serde(rename = "wagePP")]
    wage_pp: Option<f64>,
    expectation: Option<f64>,
    production: Option<f64>,
    responsibility: Option<f64>,
    luck: Option<f64>,
    potential: Option<f64>,
    #[serde(rename = "trait")]
    trait_code: Option<String>,
    trait_arg: Option<String>,
    rarity: Option<String>,
}

impl TryFrom<CandidateInput> for Candidate {
    type Error = &'static str;
    fn try_from(c: CandidateInput) -> Result<Candidate, &'static str> {
        let rarity = match c.rarity.as_deref().filter(|r| !r.is_empty()) {
            Some(code) => Some(
                Rarity::of(code)
                    .ok_or("A candidate's rarity is common, uncommon, rare, epic or legendary.")?,
            ),
            None => None,
        };
        Ok(Candidate {
            age: known(c.age).ok_or("A candidate needs a known age.")?,
            female: c.gender.as_deref() == Some("female"),
            wage_pp: known(c.wage_pp),
            expectation: known(c.expectation),
            production: known(c.production),
            responsibility: known(c.responsibility),
            luck: known(c.luck),
            potential: known(c.potential),
            trait_code: c.trait_code.filter(|t| !t.is_empty()).map(|t| Code::of(&t)),
            trait_arg: c.trait_arg.filter(|a| !a.is_empty()).map(Rc::from),
            rarity,
        })
    }
}

/// `candidateValue`'s options: `{ ctx, bonus, happinessLoss, alt }`. The
/// context defaults; an unknown bonus, happiness loss or `alt` is 0.
#[derive(Deserialize)]
#[serde(from = "CandidateOptionsInput")]
pub struct CandidateOptions {
    pub context: Context,
    pub bonus: f64,
    pub happiness_loss: f64,
    /// What 10 energy earns otherwise, in PP.
    pub alt: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CandidateOptionsInput {
    #[serde(rename = "ctx")]
    context: Option<Context>,
    bonus: Option<f64>,
    happiness_loss: Option<f64>,
    alt: Option<f64>,
}

impl From<CandidateOptionsInput> for CandidateOptions {
    fn from(o: CandidateOptionsInput) -> CandidateOptions {
        CandidateOptions {
            context: o.context.unwrap_or_default(),
            bonus: known(o.bonus).unwrap_or(0.0),
            happiness_loss: known(o.happiness_loss).unwrap_or(0.0),
            alt: known(o.alt).unwrap_or(0.0),
        }
    }
}

/// `candidateValue`'s result.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateValue {
    pub value: f64,
    pub output: f64,
    pub r#trait: f64,
    pub potential: f64,
    pub happiness: f64,
    pub wage_expectation: f64,
    /// The wage against the market, as read.
    pub reading: f64,
    pub spread: Vec<Spread>,
}
/// One of the candidate's possible values, by trait and potential (one when
/// the card's are typed).
#[derive(Serialize)]
pub struct Spread {
    #[serde(rename = "p")]
    pub probability: f64,
    pub value: f64,
}

/// A trait the candidate has or may have, as `candidateValue` weighs it
/// (None: a code the model doesn't know, worth nothing).
struct TraitRoll {
    trait_id: Option<Trait>,
    probability: f64,
    value: f64,
    wage_base: f64,
}

/// A trait roll's own figures: its wage expectation per paid point, its
/// output over the working life and the trait's value.
struct RollValue {
    wage_expectation: f64,
    output: f64,
    value: f64,
}

/// The hire as `candidateValue` and the tables build it.
fn hire_employee(bonus: f64, happiness_loss: f64) -> RulesEmployee {
    RulesEmployee {
        extra_production: 0.0,
        bonus,
        specialization: 0.0,
        happiness_loss,
        trainings_per_day: 1.0,
        traits: Some(Rc::from([])),
        ..RulesEmployee::default()
    }
}

/// A hire of `potential` as their first hand prices their trainings: that
/// draw spent, the potential the maximum.
fn first_hand(e: &RulesEmployee, potential: f64) -> RulesEmployee {
    RulesEmployee {
        potential_left: (potential - 1.0).max(0.0),
        potential_max: Some(potential),
        ..e.clone()
    }
}

/// `candidateValue`: a typed-in candidate over their working life, in PP.
pub fn candidate_value(candidate: &Candidate, options: &CandidateOptions) -> CandidateValue {
    let CandidateOptions { context, bonus, happiness_loss, alt } = options;
    let (bonus, happiness_loss, alt) = (*bonus, *happiness_loss, *alt);
    let mix = rarity_mix(candidate.rarity, context.management);
    let average = average_stat(&mix);
    let production = candidate.production.unwrap_or(average);
    let gender = if candidate.female { "female" } else { "male" };
    // Either wage reading sets the pay: the card's expectation (the wage
    // against the market, 1 = market) is the game's own; the wage, when
    // typed, is wage / (Production/4 x V).
    let shown = candidate.wage_pp.map(|wage_pp| 4.0 * wage_pp / production);
    let reading = candidate.expectation.or(shown).unwrap_or(0.0);
    // The wage paid, per shown point, / V.
    let pay = shown.unwrap_or(reading);
    let responsibility = candidate.responsibility.unwrap_or(average);
    let happiness = hire_happiness(responsibility, happiness_loss);
    let employee = RulesEmployee {
        age: candidate.age,
        production,
        trait_production: 0.0,
        extra_production: 0.0,
        responsibility,
        luck: candidate.luck.unwrap_or(average),
        bonus: with_happiness(bonus, happiness),
        happiness: Some(happiness),
        specialization: 0.0,
        wage_expectation: pay,
        happiness_loss,
        trainings_per_day: 1.0,
        traits: Some(Rc::from([])),
        ..RulesEmployee::default()
    };
    let hours = hours_left(&employee);
    let gendered = context.with_gender(gender);
    // The card's trait, or each one the rarities can roll by its chance.
    let rolls: Vec<TraitRoll> = match &candidate.trait_code {
        Some(code) => {
            let priced = code.known().filter(|t| !t.rule().partner).map(|_| {
                trait_value(code, &employee, &gendered, candidate.trait_arg.clone(), false)
            });
            vec![TraitRoll {
                trait_id: code.known(),
                probability: 1.0,
                value: priced.as_ref().and_then(|r| r.value).unwrap_or(0.0),
                wage_base: priced.map_or(0.0, |r| r.wage_base),
            }]
        }
        None => {
            let allowed = negatives_allowed(&mix);
            let rolled = rolled_traits(&employee, context, gender);
            let weight = |t: Trait| f64::from(t.rule().weight);
            let total = rolled.iter().fold(0.0, |a, r| a + weight(r.trait_id));
            let kept = rolled
                .iter()
                .filter(|r| !is_negative(r.trait_id))
                .fold(0.0, |a, r| a + weight(r.trait_id));
            rolled
                .into_iter()
                .map(|r| {
                    let without = if is_negative(r.trait_id) || kept == 0.0 {
                        0.0
                    } else {
                        (1.0 - allowed) / kept
                    };
                    TraitRoll {
                        trait_id: Some(r.trait_id),
                        probability: weight(r.trait_id) * (allowed / total + without),
                        value: r.value,
                        wage_base: r.wage_base,
                    }
                })
                .filter(|roll| roll.probability > 0.0)
                .collect()
        }
    };
    // Each roll's own output and wage, with the toolboxes their Luck finds,
    // and the trait priced at that expectation; Greedy and Modest are
    // already in the wage.
    let loot = hourly_loot(&employee, context);
    let roll_values: Vec<RollValue> = rolls
        .iter()
        .map(|roll| {
            let flat = roll
                .trait_id
                .map_or(0.0, |t| hire_production(t, employee.age, &gendered.situation));
            let paid = (production + flat).max(1.0);
            let wage_expectation = pay * production / paid;
            let output =
                (hourly_profit(&RulesEmployee { wage_expectation, ..employee.clone() }, context)
                    + loot)
                    * hours;
            let value = if roll.trait_id.is_some_and(in_wage_multiplier) {
                0.0
            } else {
                roll.value + (pay - wage_expectation) * roll.wage_base
            };
            RollValue { wage_expectation, output, value }
        })
        .collect();
    let mean = |part: fn(&RollValue) -> f64| {
        rolls
            .iter()
            .zip(&roll_values)
            .fold(0.0, |a, (roll, values)| a + roll.probability * part(values))
    };
    let output = mean(|values| values.output);
    let traits_value = mean(|values| values.value);
    let wage_expectation = mean(|values| values.wage_expectation);
    let expected = RulesEmployee { wage_expectation, ..employee.clone() };
    // The card's potential, or each one the rarities deal by its chance.
    let odds: Vec<(f64, f64)> = match candidate.potential {
        Some(potential) => vec![(potential, 1.0)],
        None => potential_odds(&mix)
            .iter()
            .enumerate()
            .filter(|&(_, &p)| p > 0.0)
            .map(|(k, &p)| (k as f64, p))
            .collect(),
    };
    // (chance, value) of each potential, its trainings priced from its first
    // hand. The memo holds one employee's figures, so each potential has its
    // own.
    let potentials: Vec<(f64, f64)> = odds
        .iter()
        .map(|&(potential, p)| {
            let e = first_hand(&expected, potential);
            let memo = Memo::default();
            let outlook = (working_days(&e) != 0.0 && potential != 0.0).then(|| {
                model_only(training_outlook(&e, context, &Price::Model, 1.0, &memo)).worth()
            });
            (p, potential_value(&e, context, potential, alt, outlook, &memo))
        })
        .collect();
    let potential = potentials.iter().fold(0.0, |a, (p, v)| a + p * v);
    let spread = rolls
        .iter()
        .zip(&roll_values)
        .flat_map(|(roll, values)| {
            potentials.iter().map(move |&(p, v)| Spread {
                probability: roll.probability * p,
                value: values.output + values.value + v,
            })
        })
        .collect();
    CandidateValue {
        value: output + traits_value + potential,
        output,
        r#trait: traits_value,
        potential,
        happiness,
        wage_expectation,
        reading,
        spread,
    }
}

// --- A paid hand of candidates ---

/// One company setting (`groups[i]` of freshSetValue): `{ ctx, bonus,
/// happinessLoss, weight, coworkers }`. The context defaults; an unknown
/// bonus or happiness loss is 0 and weight 1. Groups in
/// one setting share a newcomer.
#[derive(Deserialize)]
#[serde(from = "GroupInput")]
pub struct Group {
    pub setting: Setting,
    pub weight: f64,
    /// `g.coworkers(production, wagePP, gender)`; read when a function.
    pub coworkers: JsValue,
}

/// What a newcomer's own tables are worked out from: the context they are
/// hired into, the company's bonus and the happiness they lose.
#[derive(Clone, PartialEq)]
pub struct Setting {
    pub context: Context,
    pub bonus: f64,
    pub happiness_loss: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupInput {
    #[serde(rename = "ctx")]
    context: Option<Context>,
    bonus: Option<f64>,
    happiness_loss: Option<f64>,
    weight: Option<f64>,
    #[serde(default, with = "serde_wasm_bindgen::preserve")]
    coworkers: JsValue,
}

impl From<GroupInput> for Group {
    fn from(g: GroupInput) -> Group {
        Group {
            setting: Setting {
                context: g.context.unwrap_or_default(),
                bonus: known(g.bonus).unwrap_or(0.0),
                happiness_loss: known(g.happiness_loss).unwrap_or(0.0),
            },
            weight: known(g.weight).unwrap_or(1.0),
            coworkers: g.coworkers,
        }
    }
}

/// A rollable trait: its weight, whether it is a negative one, its wage
/// multiplier, value and wageBase by Production (priced at age 31), and the
/// flat Production it gives at each hiring age.
struct TraitRow {
    weight: f64,
    negative: bool,
    wage_multiplier: f64,
    value: [f64; STAT_COUNT],
    wage_base: [f64; STAT_COUNT],
    production: Vec<f64>,
}
/// One gender's rollable traits: their rows, total weight, and the weight
/// without the negative ones.
struct RollableTraits {
    rows: Vec<TraitRow>,
    total_weight: f64,
    kept_weight: f64,
}

impl RollableTraits {
    /// The trait `roll` (0 to 1) lands on, among all or only the ones that
    /// aren't negative.
    fn roll(&self, roll: f64, negatives: bool) -> &TraitRow {
        let mut left = roll * if negatives { self.total_weight } else { self.kept_weight };
        let mut rolled = &self.rows[0];
        for row in self.rows.iter().filter(|row| negatives || !row.negative) {
            rolled = row;
            left -= row.weight;
            if left < 0.0 {
                break;
            }
        }
        rolled
    }
}

/// The newcomer's own tables for a company setting (`ownTables`).
pub struct OwnTables {
    /// By Responsibility, per hiring age: output per paid point before wages.
    gross: Vec<Vec<f64>>,
    /// What the toolboxes a point of a hire's own Luck finds are worth an
    /// hour.
    loot_per_luck: f64,
    /// Per hiring age: the hours left.
    hours_left: Vec<f64>,
    /// Per hiring age: the working days.
    working_days: Vec<f64>,
    /// At each of `OUTLOOK_POTENTIALS`, by Production: the typical hire's
    /// training outlook per working day.
    outlook_per_day: [[f64; STAT_COUNT]; 2],
    /// The share of the typical hire's outlook that is a Health kick's
    /// (`Apart::whole`), at `RATIO_PRODUCTION`.
    whole_share: f64,
    /// At each of `OUTLOOK_POTENTIALS`, by Luck: what it adds to the typical
    /// hire's outlook per working day over their own Luck (Luck moves the
    /// rarity of training hands).
    luck_gain_per_day: [[f64; STAT_COUNT]; 2],
    /// The outlook per working day at each of `OUTLOOK_WAGES` against the
    /// typical hire's at expectation 1.
    wage_ratio: [f64; 2],
    /// Per hiring age: the outlook per working day against the typical
    /// hire's age, on the line through it and `OUTLOOK_AGE`.
    age_ratio: Vec<f64>,
    /// By Responsibility: what the happiness it gives adds to a Production
    /// point's margin, as wage expectation (`margin_per_point`).
    happiness_wage: [f64; STAT_COUNT],
    /// By gender, as `GENDERS` lists them.
    traits: [RollableTraits; 2],
    /// The typical hire's working days.
    typical_working_days: f64,
}

impl OwnTables {
    /// What `potential` trainings earn above `alt` each, for a hire of
    /// Production `p`, Luck `l` and Responsibility `r` at hiring age `age`
    /// (an index) who costs `wage` (expectation per paid point): each at
    /// the outlook of their first hand, on the line through the outlooks
    /// at `OUTLOOK_POTENTIALS`, then moved by their wage and happiness and
    /// by their age as the typical hire's outlook moves with them.
    #[allow(clippy::too_many_arguments)]
    fn trainings(
        &self,
        p: usize,
        l: usize,
        r: usize,
        age: usize,
        potential: usize,
        alt: f64,
        wage: f64,
    ) -> f64 {
        let at = |i: usize| self.outlook_per_day[i][p] + self.luck_gain_per_day[i][l];
        let [low, high] = OUTLOOK_POTENTIALS;
        let per_day = (at(0) + (at(1) - at(0)) * (potential as f64 - low) / (high - low))
            * self.wage_ratio_at(wage - self.happiness_wage[r])
            * self.age_ratio[age];
        let days = self.working_days[age];
        // A Health kick's day is worth as much whenever it is taken.
        let left = |k: f64| if k < days { days - k * (1.0 - self.whole_share) } else { 0.0 };
        (0..potential).fold(0.0, |a, k| a + (per_day * left(k as f64) - alt).max(0.0))
    }

    /// The outlook per working day at wage expectation `wage` against the
    /// typical hire's at 1: on the line through 1 and the nearer of
    /// `OUTLOOK_WAGES`, never below 0.
    fn wage_ratio_at(&self, wage: f64) -> f64 {
        let i = usize::from(wage > 1.0);
        let knot = OUTLOOK_WAGES[i];
        (1.0 + (self.wage_ratio[i] - 1.0) * (wage - 1.0) / (knot - 1.0)).max(0.0)
    }
}

/// Own tables kept for their setting.
struct CachedOwnTables {
    setting: Setting,
    tables: Rc<OwnTables>,
}

/// Settings whose own tables are kept, the oldest dropped first: a page
/// works out one per recruiting company and coworker mix, and each is a few
/// kilobytes.
const OWN_TABLES_KEPT: usize = 200;

thread_local! {
    static OWN_TABLES: RefCell<Vec<CachedOwnTables>> = const { RefCell::new(Vec::new()) };
}

/// Drops every cached own table (they depend on the paid rule).
pub fn clear_own_tables() {
    OWN_TABLES.with(|cache| cache.borrow_mut().clear());
}
pub fn own_tables_cached(setting: &Setting) -> Option<Rc<OwnTables>> {
    OWN_TABLES.with(|cache| {
        let cache = cache.borrow();
        cache.iter().find(|cached| cached.setting == *setting).map(|cached| cached.tables.clone())
    })
}
fn cache_own_tables(setting: Setting, tables: Rc<OwnTables>) {
    OWN_TABLES.with(|cache| {
        let mut cache = cache.borrow_mut();
        if cache.len() >= OWN_TABLES_KEPT {
            cache.remove(0);
        }
        cache.push(CachedOwnTables { setting, tables });
    });
}

/// The Production and Luck the training outlook is worked out at; the
/// stats between take the line between their neighbours, and Luck adds to
/// the outlook at Production. Over a dealt hand this is about 1% off
/// working out every pair (5% at most), for a tenth of the work.
const OUTLOOK_STATS: [f64; 6] = [1.0, 2.0, 3.0, 5.0, 8.0, Hire::MAX_STAT];
const OUTLOOK_LUCKS: [f64; 4] = [1.0, 2.0, 5.0, Hire::MAX_STAT];
/// The potentials the training outlook is worked out at, each from its
/// first hand; a potential between or beyond them takes the line through
/// the two. Over dealt hands a slot's rate is about 0.2% off working out
/// every potential a rarity deals (3% at most), for a third of the work.
const OUTLOOK_POTENTIALS: [f64; 2] = [5.0, 8.0];
/// The outlooks worked out at each of `OUTLOOK_POTENTIALS`.
const OUTLOOKS_EACH: usize = OUTLOOK_STATS.len() + OUTLOOK_LUCKS.len();
/// How far above `CFG.wage_floor` the wage expectation a hand deals goes.
const DEALT_WAGE_SPREAD: f64 = 0.6;
/// A candidate's own wage, happiness and age move their trainings' worth
/// a day: a cheaper or happier hire earns more on each Production point a
/// card gives, a younger one has more later hands to build on. The typical
/// hire's outlook is worked out again at the least and the most wage
/// expectation a hand deals and at `OUTLOOK_AGE`, from the first hand at
/// the higher of `OUTLOOK_POTENTIALS` (at the lower, applied to every
/// potential, the ratios run too high), and in settings that train on
/// each candidate's outlook moves by its ratio to the typical hire's.
/// Without them the typical hire's outlook prices a hand's best candidates,
/// mostly cheap and young, about a tenth under the Hire form's figures.
const OUTLOOK_WAGES: [f64; 2] = [CFG.wage_floor, CFG.wage_floor + DEALT_WAGE_SPREAD];
const OUTLOOK_AGE: f64 = 20.0;
/// The Production the ratios are worked out at, one of `OUTLOOK_STATS`.
const RATIO_PRODUCTION: f64 = 3.0;

/// A table by stat (1 to `Hire::MAX_STAT`) from values at `stats`, each
/// stat between two of them on the line between their values.
fn by_stat(stats: &[f64], values: &[f64]) -> [f64; STAT_COUNT] {
    let mut table = [0.0; STAT_COUNT];
    for (s, cell) in table.iter_mut().enumerate().skip(Hire::MIN_STAT as usize) {
        let x = s as f64;
        let i = stats.iter().position(|&at| at >= x).unwrap_or(stats.len() - 1).max(1);
        let (a, b) = (stats[i - 1], stats[i]);
        *cell = values[i - 1] + (values[i] - values[i - 1]) * (x - a) / (b - a);
    }
    table
}

/// The newcomer's own tables (`ownTables`), built a step at a time. A
/// `step` works out one value: the training outlook at the next of
/// `OUTLOOK_STATS`, then at the next of `OUTLOOK_LUCKS`, each at both
/// `OUTLOOK_POTENTIALS` in turn; then at each of `OUTLOOK_WAGES` and
/// `OUTLOOK_AGE`; then, once those are done, the next trait.
pub struct OwnTablesBuilder {
    setting: Setting,
    /// The hire at age 31, average Production and wage expectation 1.
    typical_hire: RulesEmployee,
    gross: Vec<Vec<f64>>,
    loot_per_luck: f64,
    hours_left: Vec<f64>,
    working_days: Vec<f64>,
    /// The typical hire's outlook per working day at each of
    /// `OUTLOOK_POTENTIALS`: at each of `OUTLOOK_STATS`, then at each of
    /// `OUTLOOK_LUCKS`, as far as worked out.
    outlooks: [Vec<f64>; 2],
    /// `OwnTables::whole_share`.
    whole_share: f64,
    /// The outlook per working day at each of `OUTLOOK_WAGES`, then at
    /// `OUTLOOK_AGE`, as far as worked out.
    ratio_outlooks: Vec<f64>,
    /// Gained traits' values, shared by one stat's outlooks at both
    /// potentials.
    shared: Rc<SharedTraits>,
    trait_rows: [Vec<TraitRow>; 2],
    /// Traits by gender.
    next_gender: usize,
    next_trait: usize,
}

const GENDERS: [&str; 2] = ["male", "female"];

impl OwnTablesBuilder {
    pub fn new(setting: &Setting) -> OwnTablesBuilder {
        let setting = setting.clone();
        let context = &setting.context;
        let hire = hire_employee(setting.bonus, setting.happiness_loss);
        let typical_hire = RulesEmployee {
            age: 31.0,
            production: Hire::AVERAGE_STAT,
            wage_expectation: 1.0,
            ..hire.clone()
        };
        // Per age: output per paid point before wages (by Responsibility),
        // hours left, working days.
        let mut gross = vec![Vec::new(); STAT_COUNT];
        let (mut hours, mut days) = (Vec::new(), Vec::new());
        for age in 0..AGE_COUNT {
            let employee = RulesEmployee {
                age: Hire::MIN_AGE + age as f64,
                production: CFG.output_divisor,
                wage_expectation: 0.0,
                ..hire.clone()
            };
            for (r, row) in gross.iter_mut().enumerate().skip(Hire::MIN_STAT as usize) {
                let happy_bonus =
                    with_happiness(hire.bonus, hire_happiness(r as f64, hire.happiness_loss));
                row.push(hourly_profit(
                    &RulesEmployee { bonus: happy_bonus, ..employee.clone() },
                    context,
                ));
            }
            hours.push(hours_left(&employee));
            days.push(working_days(&employee));
        }
        // Toolboxes found go up with Luck point for point.
        let loot_per_luck = hourly_loot(&RulesEmployee { luck: 1.0, ..hire }, context);
        OwnTablesBuilder {
            setting,
            typical_hire,
            gross,
            loot_per_luck,
            hours_left: hours,
            working_days: days,
            outlooks: Default::default(),
            whole_share: 0.0,
            ratio_outlooks: Vec::new(),
            shared: Rc::default(),
            trait_rows: Default::default(),
            next_gender: 0,
            next_trait: 0,
        }
    }

    /// One step; the tables once they are built (and cached).
    pub fn step(&mut self) -> Option<Rc<OwnTables>> {
        let typical_days = working_days(&self.typical_hire);
        let done = self.outlooks[0].len() + self.outlooks[1].len();
        if done < OUTLOOK_POTENTIALS.len() * OUTLOOKS_EACH {
            // Production at the typical hire's Luck, then Luck at their
            // Production, from the potential's first hand: each at both
            // potentials in turn, which share gained traits' values.
            let (point, i) = (done / 2, done % 2);
            let employee = match OUTLOOK_STATS.get(point) {
                Some(&production) => RulesEmployee { production, ..self.typical_hire.clone() },
                None => RulesEmployee {
                    luck: OUTLOOK_LUCKS[point - OUTLOOK_STATS.len()],
                    ..self.typical_hire.clone()
                },
            };
            let outlook = sharing_traits(&self.shared, || {
                model_only(training_outlook(
                    &first_hand(&employee, OUTLOOK_POTENTIALS[i]),
                    &self.setting.context,
                    &Price::Model,
                    1.0,
                    &Memo::default(),
                ))
            });
            self.outlooks[i].push(outlook.value / typical_days);
            if i == 1 && OUTLOOK_STATS.get(point) == Some(&RATIO_PRODUCTION) && outlook.value > 0.0
            {
                self.whole_share = outlook.apart.whole / outlook.value;
            }
            if i == 1 {
                // The next stat's employee shares none of them.
                self.shared = Rc::default();
            }
            return None;
        }
        // Settings that don't train on (the planner snapshot's scout value)
        // keep the typical hire's outlook: a first hand's alone bends
        // sharply with the wage, and the ratios put a scouted hand's worth
        // further off than the typical hire does.
        let ratios = if self.setting.context.future_training { OUTLOOK_WAGES.len() + 1 } else { 0 };
        if self.ratio_outlooks.len() < ratios {
            let base = RulesEmployee { production: RATIO_PRODUCTION, ..self.typical_hire.clone() };
            let employee = match OUTLOOK_WAGES.get(self.ratio_outlooks.len()) {
                Some(&wage_expectation) => RulesEmployee { wage_expectation, ..base },
                None => RulesEmployee { age: OUTLOOK_AGE, ..base },
            };
            let outlook = model_only(training_outlook(
                &first_hand(&employee, OUTLOOK_POTENTIALS[1]),
                &self.setting.context,
                &Price::Model,
                1.0,
                &Memo::default(),
            ))
            .value;
            self.ratio_outlooks.push(outlook / working_days(&employee));
            return None;
        }
        while self.next_gender < 2 {
            let gender = GENDERS[self.next_gender];
            let rollable: Vec<Trait> = TRAITS
                .iter()
                .copied()
                .filter(|t| {
                    t.rule().weight > 0 && t.rule().gender.is_none_or(|g| gender_name(g) == gender)
                })
                .collect();
            if let Some(&rolled) = rollable.get(self.next_trait) {
                // Each priced by Production at age 31 at expectation 1
                // (wageBase moves it), with the flat Production it gives at
                // each hiring age.
                let gender_context = self.setting.context.with_gender(gender);
                let mut value = [0.0; STAT_COUNT];
                let mut wage_base = [0.0; STAT_COUNT];
                if !rolled.rule().partner && !in_wage_multiplier(rolled) {
                    for p in Hire::MIN_STAT as usize..STAT_COUNT {
                        let priced = trait_value(
                            &Code::Known(rolled),
                            &RulesEmployee { production: p as f64, ..self.typical_hire.clone() },
                            &gender_context,
                            None,
                            false,
                        );
                        value[p] = priced.value.unwrap_or(0.0);
                        wage_base[p] = priced.wage_base;
                    }
                }
                let production = (0..AGE_COUNT)
                    .map(|age| {
                        hire_production(
                            rolled,
                            Hire::MIN_AGE + age as f64,
                            &gender_context.situation,
                        )
                    })
                    .collect();
                self.trait_rows[self.next_gender].push(TraitRow {
                    weight: f64::from(rolled.rule().weight),
                    negative: is_negative(rolled),
                    wage_multiplier: wage_multiplier(rolled),
                    value,
                    wage_base,
                    production,
                });
                self.next_trait += 1;
                return None;
            }
            self.next_gender += 1;
            self.next_trait = 0;
        }
        let traits = std::mem::take(&mut self.trait_rows).map(|rows| {
            let total_weight = rows.iter().fold(0.0, |a, row| a + row.weight);
            let kept_weight =
                rows.iter().filter(|row| !row.negative).fold(0.0, |a, row| a + row.weight);
            RollableTraits { rows, total_weight, kept_weight }
        });
        // At each potential, by Production, and what Luck adds over the
        // typical hire's own.
        let own_luck = OUTLOOK_LUCKS.iter().position(|&luck| luck == self.typical_hire.luck);
        let curves = |i: usize| {
            let (at_stats, at_lucks) = self.outlooks[i].split_at(OUTLOOK_STATS.len());
            let own = own_luck.map_or(0.0, |j| at_lucks[j]);
            let luck_gain: Vec<f64> = at_lucks.iter().map(|v| v - own).collect();
            (by_stat(&OUTLOOK_STATS, at_stats), by_stat(&OUTLOOK_LUCKS, &luck_gain))
        };
        let [(low, low_luck), (high, high_luck)] = [curves(0), curves(1)];
        // The ratios against the typical hire at `RATIO_PRODUCTION`, at the
        // higher potential, for both; none worked out or no outlook to move
        // is no ratio.
        let at_ratio = OUTLOOK_STATS
            .iter()
            .position(|&p| p == RATIO_PRODUCTION)
            .map_or(0.0, |i| self.outlooks[1][i]);
        let ratio = |k: usize| match self.ratio_outlooks.get(k) {
            Some(v) if at_ratio > 0.0 => v / at_ratio,
            _ => 1.0,
        };
        let wage_ratio = [ratio(0), ratio(1)];
        let age_slope = (ratio(2) - 1.0) / (OUTLOOK_AGE - self.typical_hire.age);
        let age_ratio = (0..AGE_COUNT)
            .map(|a| {
                (1.0 + age_slope * (Hire::MIN_AGE + a as f64 - self.typical_hire.age)).max(0.0)
            })
            .collect();
        let happiness_wage = std::array::from_fn(|r| {
            (hire_happiness(r as f64, self.setting.happiness_loss) - 50.0) / 100.0
                * self.setting.context.sell_ratio
        });
        let tables = Rc::new(OwnTables {
            gross: std::mem::take(&mut self.gross),
            loot_per_luck: self.loot_per_luck,
            hours_left: std::mem::take(&mut self.hours_left),
            working_days: std::mem::take(&mut self.working_days),
            outlook_per_day: [low, high],
            whole_share: self.whole_share,
            luck_gain_per_day: [low_luck, high_luck],
            wage_ratio,
            age_ratio,
            happiness_wage,
            traits,
            typical_working_days: typical_days,
        });
        cache_own_tables(self.setting.clone(), tables.clone());
        Some(tables)
    }

    pub fn run(mut self) -> Rc<OwnTables> {
        loop {
            if let Some(tables) = self.step() {
                return tables;
            }
        }
    }
}

/// `rate`: a fixed PP a slot-day, 'slot' (solved for the rate a slot earns
/// taking the best of one hand) or 'reroll' (the rate it earns rerolling
/// until a hand clears the bar). Decoded from `'slot'`, `'reroll'` or a
/// number (unknown is 0).
#[derive(Clone, Copy)]
pub enum Rate {
    Fixed(f64),
    Slot,
    Reroll,
}

impl<'de> Deserialize<'de> for Rate {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Rate, D::Error> {
        struct RateVisitor;
        impl Visitor<'_> for RateVisitor {
            type Value = Rate;
            fn expecting(&self, formatter: &mut core::fmt::Formatter) -> core::fmt::Result {
                formatter.write_str("'slot', 'reroll' or a number")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Rate, E> {
                match v {
                    "slot" => Ok(Rate::Slot),
                    "reroll" => Ok(Rate::Reroll),
                    _ => Err(E::invalid_value(de::Unexpected::Str(v), &self)),
                }
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Rate, E> {
                Ok(Rate::Fixed(known(Some(v)).unwrap_or(0.0)))
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Rate, E> {
                self.visit_f64(v as f64)
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Rate, E> {
                self.visit_f64(v as f64)
            }
            fn visit_unit<E: de::Error>(self) -> Result<Rate, E> {
                Ok(Rate::Fixed(0.0))
            }
        }
        deserializer.deserialize_any(RateVisitor)
    }
}

/// `freshSetValue`'s options: `{ alt, slots, draws, seed, rate, management
/// }`; unknown ones are 0, 3, 6,000, 1, a rate of 0 and 0. `alt` is what 10
/// energy earns otherwise, in PP: the hand costs it, and each training
/// counts above it. `management` is levels added to the owner's Management
/// for the hand's rarity odds (a Recruiter's scouted hand). Slots, draws
/// and the seed are whole numbers: a known one is rounded toward 0 into
/// `u32`'s range.
#[derive(Clone, Copy, Deserialize)]
#[serde(from = "FreshSetOptionsInput")]
pub struct FreshSetOptions {
    pub alt: f64,
    pub slots: u32,
    pub draws: u32,
    pub seed: u32,
    pub rate: Rate,
    pub management: f64,
}

#[derive(Deserialize)]
struct FreshSetOptionsInput {
    alt: Option<f64>,
    slots: Option<f64>,
    draws: Option<f64>,
    seed: Option<f64>,
    rate: Option<Rate>,
    management: Option<f64>,
}

impl From<FreshSetOptionsInput> for FreshSetOptions {
    fn from(o: FreshSetOptionsInput) -> FreshSetOptions {
        FreshSetOptions {
            alt: known(o.alt).unwrap_or(0.0),
            slots: known(o.slots).map_or(CFG.recruiting.candidate_slots as u32, |n| n as u32),
            draws: known(o.draws).map_or(6000, |n| n as u32),
            seed: known(o.seed).map_or(1, |n| n as u32),
            rate: o.rate.unwrap_or(Rate::Fixed(0.0)),
            management: known(o.management).unwrap_or(0.0),
        }
    }
}

/// A drawn candidate as the pick ranks them: their value at the rate, its
/// gross and working days, and the chance they are the best of `slots`.
pub struct Pick {
    pub value: f64,
    pub gross: f64,
    pub days: f64,
    pub probability: f64,
}
/// A pick's value, its gross and working days, and the chance it is the
/// one taken.
#[derive(Clone, Copy)]
pub struct RankedPick {
    pub value: f64,
    pub gross: f64,
    pub days: f64,
    pub probability: f64,
}
/// `freshSetValue`'s result; `beat(bar)` reads the sorted picks.
pub struct FreshSet {
    pub best: f64,
    pub gross: f64,
    pub days: f64,
    pub rate: f64,
    pub average: f64,
    pub coworkers: f64,
    pub picks: Vec<RankedPick>,
}

/// What a newcomer does to the coworkers, read on the wage grid
/// (`wage_grid`): by gender as `GENDERS` lists them, then by Production
/// (None without coworkers).
pub type CoworkerRows = [[Option<Vec<f64>>; STAT_COUNT]; 2];

/// A group of a hand with what the newcomer does to the coworkers.
pub struct SetGroup<'a> {
    pub setting: &'a Setting,
    pub weight: f64,
    pub coworkers: CoworkerRows,
}

/// A group as the draws read it: its weight, the newcomer's tables, the
/// rarity odds and the coworkers on the wage grid.
struct GroupTables {
    weight: f64,
    own: Rc<OwnTables>,
    odds: [f64; 5],
    coworkers: CoworkerRows,
}

/// A drawn candidate: their value and their working days.
#[derive(Clone, Copy)]
struct DrawnCandidate {
    value: f64,
    days: f64,
}

/// The pick at one rate: the candidates ranked, and the means over them.
struct Picked {
    picks: Vec<Pick>,
    best: f64,
    gross: f64,
    days: f64,
}

/// The expectation x Greedy/Modest grid the coworkers callback is read on.
pub fn wage_grid() -> [f64; 11] {
    std::array::from_fn(|i| 0.6 + i as f64 * 0.1)
}

/// The chance that the k-th worst (from 0) of `draws` candidates is the
/// best of `slots` drawn: ((k + 1) / draws)^slots - (k / draws)^slots,
/// summed as (a^(s-1) + a^(s-2) b + ... + b^(s-1)) / draws, so no two
/// near-equal powers are subtracted.
fn best_of_chance(k: usize, draws: u32, slots: u32) -> f64 {
    let n = f64::from(draws);
    let (a, b) = ((k as f64 + 1.0) / n, k as f64 / n);
    let (mut sum, mut b_power) = (0.0, 1.0);
    for _ in 0..slots {
        sum = sum * a + b_power;
        b_power *= b;
    }
    sum / n
}

/// The mulberry32 generator.
pub struct Mulberry32 {
    state: u32,
}
impl Mulberry32 {
    pub fn new(seed: u32) -> Self {
        Mulberry32 { state: seed }
    }
    pub fn next(&mut self) -> f64 {
        self.state = self.state.wrapping_add(0x6d2b79f5);
        let s = self.state;
        let mut t = (s ^ (s >> 15)).wrapping_mul(1 | s);
        t = t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t)) ^ t;
        f64::from(t ^ (t >> 14)) / 4294967296.0
    }
}

/// The index `roll` (0 to 1) lands on among `odds` (summing to 1).
fn pick_index(odds: &[f64], roll: f64) -> usize {
    let mut left = roll;
    for (i, &p) in odds.iter().enumerate() {
        left -= p;
        if left < 0.0 && p > 0.0 {
            return i;
        }
    }
    odds.iter().rposition(|&p| p > 0.0).unwrap_or(0)
}
/// The whole number `roll` (0 to 1) lands on in `range`, evenly.
fn whole_in(range: Range, roll: f64) -> f64 {
    range.min + (roll * (range.max - range.min + 1.0)).floor()
}

/// A candidate's Production, Luck and Responsibility at `tier`: each starts
/// at its least, and every other point of the rarity's goes to one of the
/// three at random.
fn deal_stats(tier: &CandidateTier, random: &mut Mulberry32) -> [f64; 3] {
    let points = whole_in(tier.stat_points, random.next());
    let mut stats = [Hire::MIN_STAT; 3];
    for _ in 0..(points - 3.0 * Hire::MIN_STAT) as usize {
        stats[((random.next() * 3.0) as usize).min(2)] += 1.0;
    }
    stats
}

/// `freshSetValue`: what a paid hand of candidates is worth, the pick
/// seeing each candidate's whole card; a group's `coworkers` callback is
/// read on the wage grid.
pub fn fresh_set_value(groups: &[Group], options: &FreshSetOptions) -> Result<FreshSet, JsValue> {
    if groups.is_empty() {
        return Err(JsValue::from_str("freshSetValue: no groups"));
    }
    let grid = wage_grid();
    let mut read = Vec::with_capacity(groups.len());
    for group in groups {
        // What a newcomer does to the coworkers, by gender, Production and wage.
        let mut coworkers = CoworkerRows::default();
        if group.coworkers.is_function() {
            for (gender, by_production) in GENDERS.iter().zip(&mut coworkers) {
                for (p, slot) in by_production.iter_mut().enumerate().skip(Hire::MIN_STAT as usize)
                {
                    let production = p as f64;
                    let mut row = Vec::with_capacity(grid.len());
                    for &x in &grid {
                        row.push(call_js_function(
                            &group.coworkers,
                            production,
                            production / CFG.output_divisor * x,
                            gender,
                        )?);
                    }
                    *slot = Some(row);
                }
            }
        }
        read.push(SetGroup { setting: &group.setting, weight: group.weight, coworkers });
    }
    Ok(fresh_set_of(read, options))
}

/// A hand over groups whose coworkers are read already (at least one
/// group).
pub fn fresh_set_of(groups: Vec<SetGroup>, options: &FreshSetOptions) -> FreshSet {
    let FreshSetOptions { alt, slots, draws, seed, rate, management } = *options;
    let grid = wage_grid();
    let mut known: Vec<(&Setting, Rc<OwnTables>)> = Vec::new();
    let mut tables = Vec::with_capacity(groups.len());
    for group in groups {
        let setting = group.setting;
        let own = match known.iter().find(|(s, _)| **s == *setting) {
            Some((_, own)) => own.clone(),
            None => {
                let own = own_tables_cached(setting)
                    .unwrap_or_else(|| OwnTablesBuilder::new(setting).run());
                known.push((setting, own.clone()));
                own
            }
        };
        let odds = candidate_odds(setting.context.management + management);
        tables.push(GroupTables { weight: group.weight, own, odds, coworkers: group.coworkers });
    }
    let coworker_at = |row: &Option<Vec<f64>>, x: f64| -> f64 {
        let Some(row) = row else { return 0.0 };
        let f = ((x - grid[0]) / 0.1).clamp(0.0, (grid.len() - 1) as f64);
        let i = ((grid.len() - 2) as f64).min(f.floor());
        let index = i as usize;
        row[index] + (row[index + 1] - row[index]) * (f - i)
    };
    let weights = tables.iter().fold(0.0, |a, t| a + t.weight);
    let mut random = Mulberry32 { state: seed };
    let mut candidates: Vec<DrawnCandidate> = Vec::new();
    let mut coworker_sum = 0.0;
    for _ in 0..draws {
        let mut roll = random.next() * weights;
        let mut group = &tables[0];
        for t in &tables {
            roll -= t.weight;
            if roll < 0.0 {
                group = t;
                break;
            }
        }
        let own = &*group.own;
        let gender = if random.next() < 0.5 { 0 } else { 1 };
        let tier = &CFG.recruiting.tiers[pick_index(&group.odds, random.next())];
        let [production, luck, responsibility] = deal_stats(tier, &mut random);
        let expectation = CFG.wage_floor + random.next() * DEALT_WAGE_SPREAD;
        let age = (random.next() * AGE_COUNT as f64).floor() as usize;
        let potential = whole_in(tier.potential, random.next()) as usize;
        let rolled = own.traits[gender].roll(random.next(), tier.negative_traits);
        let (p, l, r) = (production as usize, luck as usize, responsibility as usize);
        let scale = own.working_days[age] / own.typical_working_days;
        // w is the expectation per paid point; x, the wage / (Production/4
        // x V), holds the trait's paid Production.
        let w = expectation * rolled.wage_multiplier;
        let x = w * (production + rolled.production[age]).max(1.0) / production;
        let coworker_effect = coworker_at(&group.coworkers[gender][p], x);
        coworker_sum += coworker_effect;
        let hours = own.hours_left[age];
        let output = (production / CFG.output_divisor * (own.gross[r][age] - w)
            + own.loot_per_luck * luck)
            * hours;
        let trait_value = (rolled.value[p] + (1.0 - w) * rolled.wage_base[p]) * scale;
        // Their wage over all the Production they put out, as the Hire
        // form's candidate has it.
        let wage = w * production / (production + rolled.production[age]).max(1.0);
        let trainings = own.trainings(p, l, r, age, potential, alt, wage);
        let value = output + coworker_effect + trait_value + trainings;
        candidates.push(DrawnCandidate { value, days: own.working_days[age] });
    }
    let chances: Vec<f64> =
        (0..candidates.len()).map(|k| best_of_chance(k, draws, slots)).collect();
    let pick_at = |day_rate: f64| {
        let net: Vec<f64> = candidates.iter().map(|c| c.value - day_rate * c.days).collect();
        let mut order: Vec<usize> = (0..candidates.len()).collect();
        sort_places(&mut order, &|a, b| net[a].total_cmp(&net[b]));
        let picks: Vec<Pick> = order
            .iter()
            .zip(&chances)
            .map(|(&i, &probability)| {
                let c = &candidates[i];
                Pick { value: net[i], gross: c.value, days: c.days, probability }
            })
            .collect();
        let mean =
            |part: fn(&Pick) -> f64| picks.iter().fold(0.0, |a, x| a + x.probability * part(x));
        let (best, gross, days) = (mean(|x| x.value), mean(|x| x.gross), mean(|x| x.days));
        Picked { picks, best, gross, days }
    };
    let mut day_rate = match rate {
        Rate::Fixed(v) => v,
        Rate::Slot | Rate::Reroll => 0.0,
    };
    let mut picked = pick_at(day_rate);
    match rate {
        Rate::Fixed(_) => {}
        // The slot's rate and the pick depend on each other; a few rounds settle it.
        Rate::Slot => {
            for _ in 0..4 {
                // No working days at all: the surplus is taken as a day's.
                let days = if picked.days == 0.0 { 1.0 } else { picked.days };
                day_rate = ((picked.gross - alt) / days).max(0.0);
                picked = pick_at(day_rate);
            }
        }
        // Rerolling for `alt` until a hand clears the bar, the slot earns
        // the rate at which the bar is 0: a new hand's best is worth `alt`
        // above 0, E[(X)+] = alt. A higher rate lowers every surplus.
        Rate::Reroll => {
            let above =
                |p: &Picked| p.picks.iter().fold(0.0, |a, x| a + x.probability * x.value.max(0.0));
            if above(&picked) > alt {
                let (mut low, mut high) = (0.0, 0.0f64);
                for c in candidates.iter().filter(|c| c.days > 0.0) {
                    high = high.max(c.value / c.days);
                }
                for _ in 0..48 {
                    let mid = (low + high) / 2.0;
                    if above(&pick_at(mid)) > alt {
                        low = mid;
                    } else {
                        high = mid;
                    }
                }
                day_rate = high;
                picked = pick_at(day_rate);
            }
        }
    }
    let Picked { picks, best, gross, days } = picked;
    let mut ranked: Vec<RankedPick> = picks
        .iter()
        .map(|x| RankedPick {
            value: x.value,
            gross: x.gross,
            days: x.days,
            probability: x.probability,
        })
        .collect();
    sort_list(&mut ranked, &|x, y| x.value.total_cmp(&y.value));
    FreshSet {
        best,
        gross,
        days,
        rate: day_rate,
        average: candidates.iter().fold(0.0, |a, c| a + c.value - day_rate * c.days)
            / f64::from(draws),
        coworkers: coworker_sum / f64::from(draws),
        picks: ranked,
    }
}

// --- Hands a planner weighs ---

/// A candidate dealt as the game deals one, for a planner to weigh where a
/// hand's worth isn't the newcomer's own tables' (a hand in a disabled
/// company is worth what the plan makes of each candidate): the card, and
/// the share of dealt candidates it stands for (`weight`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Dealt {
    pub rarity: &'static str,
    pub gender: &'static str,
    pub production: f64,
    pub luck: f64,
    pub responsibility: f64,
    /// The wage expectation, 1 = the market's wage for their Production.
    pub expectation: f64,
    pub age: f64,
    pub potential: f64,
    /// The trait's code, and Diamond in the Rough's stat; a Specialist's
    /// good is left to the caller (the company's, as the tables take it).
    #[serde(rename = "trait")]
    pub trait_code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arg: Option<&'static str>,
    pub weight: f64,
}

/// `per_rarity` candidates of each rarity, dealt as `fresh_set_of` deals
/// them (gender, stats, wage expectation, age, potential and trait), from
/// `seed`. Rarity sets most of a candidate's worth and the rarer ones are
/// few, so each rarity is drawn as often and weighed by its odds at
/// `management` levels: the weights sum to 1.
pub fn deal_candidates(management: f64, per_rarity: u32, seed: u32) -> Vec<Dealt> {
    let odds = candidate_odds(management);
    let mut random = Mulberry32 { state: seed };
    let mut out = Vec::new();
    for (rarity, (&chance, tier)) in Rarity::ALL.iter().zip(odds.iter().zip(&CFG.recruiting.tiers))
    {
        // Every rarity is dealt, one the odds never deal weighing 0, so the
        // same seed deals the same candidates at any Management.
        for _ in 0..per_rarity {
            let gender = if random.next() < 0.5 { GENDERS[0] } else { GENDERS[1] };
            let [production, luck, responsibility] = deal_stats(tier, &mut random);
            let expectation = CFG.wage_floor + random.next() * DEALT_WAGE_SPREAD;
            let age = Hire::MIN_AGE + (random.next() * AGE_COUNT as f64).floor();
            let potential = whole_in(tier.potential, random.next());
            let rollable: Vec<Trait> = TRAITS
                .iter()
                .copied()
                .filter(|t| {
                    let r = t.rule();
                    r.weight > 0
                        && r.gender.is_none_or(|g| gender_name(g) == gender)
                        && (tier.negative_traits || !is_negative(*t))
                })
                .collect();
            let total = rollable.iter().fold(0.0, |a, t| a + f64::from(t.rule().weight));
            let mut left = random.next() * total;
            let mut rolled = rollable[0];
            for &t in &rollable {
                rolled = t;
                left -= f64::from(t.rule().weight);
                if left < 0.0 {
                    break;
                }
            }
            const STATS: [&str; 3] = ["production", "luck", "responsibility"];
            let stat = STATS[((random.next() * 3.0) as usize).min(2)];
            let arg = (rolled.rule().arg == crate::traits::ArgumentKind::Stat).then_some(stat);
            out.push(Dealt {
                rarity: rarity.code(),
                gender,
                production,
                luck,
                responsibility,
                expectation,
                age,
                potential,
                trait_code: rolled.code(),
                arg,
                weight: chance / f64::from(per_rarity),
            });
        }
    }
    out
}

/// A candidate whose worth is known: what they add, their working days and
/// the share of dealt candidates they stand for.
#[derive(Clone, Copy, Deserialize)]
pub struct Weighed {
    pub value: f64,
    pub days: f64,
    pub weight: f64,
}

/// A paid hand of `slots` candidates drawn from `candidates` by weight,
/// the pick the best of them, at a slot rate of 0: what holding the slot
/// meanwhile costs is in the values already. For `bar`, `run` and `beat`
/// as `fresh_set_of`'s.
pub fn fresh_set_of_values(candidates: &[Weighed], slots: u32) -> FreshSet {
    let known: Vec<Weighed> = candidates
        .iter()
        .copied()
        .filter(|c| c.value.is_finite() && c.weight > 0.0 && c.weight.is_finite())
        .collect();
    let total = known.iter().fold(0.0, |a, c| a + c.weight);
    let mut order: Vec<usize> = (0..known.len()).collect();
    sort_places(&mut order, &|a, b| known[a].value.total_cmp(&known[b].value));
    // The chance the best of `slots` is this one: F^slots - (F - its share)^slots.
    let (mut below, mut picks) = (0.0, Vec::with_capacity(known.len()));
    for &i in &order {
        let c = known[i];
        let share = if total > 0.0 { c.weight / total } else { 0.0 };
        let upto = (below + share).min(1.0);
        let probability = upto.powi(slots as i32) - below.powi(slots as i32);
        below = upto;
        picks.push(RankedPick { value: c.value, gross: c.value, days: c.days, probability });
    }
    let mean =
        |part: fn(&RankedPick) -> f64| picks.iter().fold(0.0, |a, x| a + x.probability * part(x));
    let (best, gross, days) = (mean(|x| x.value), mean(|x| x.gross), mean(|x| x.days));
    let average = if total > 0.0 {
        known.iter().fold(0.0, |a, c| a + c.weight * c.value) / total
    } else {
        0.0
    };
    FreshSet { best, gross, days, rate: 0.0, average, coworkers: 0.0, picks }
}

/// A fresh set's figures: `{ best, gross, days, rate, average, coworkers }`.
#[derive(Serialize)]
pub struct Summary {
    best: f64,
    gross: f64,
    days: f64,
    rate: f64,
    average: f64,
    coworkers: f64,
}

/// A run of rerolls: the bar the hand in hand must clear, about how many
/// rerolls it takes from a hand that doesn't (infinite when none would),
/// and about how many days past today the slot stays empty meanwhile
/// (`empty`, 0 when the run is taken as done at once).
#[derive(Serialize)]
pub struct Rerolls {
    pub bar: f64,
    pub rerolls: f64,
    pub empty: f64,
}

/// A slot filled from scratch by rerolling to the bar (see `Costs`):
/// Recruit, then rerolls, each hand kept when its pick clears the bar after
/// it. On average the hire kept is worth `gross` over `days` working days,
/// the energy paid comes to `energy` (PP) over `hands` hands, `today` of
/// them dealt today, and the slot stays empty `empty` days past today;
/// `value` = gross - the slot's rate for those days and the empty ones -
/// energy, the bar for a hand in hand at the same costs. `hands`, `energy`
/// and `empty` are infinite when no hand would ever clear it.
#[derive(Serialize)]
pub struct Run {
    pub value: f64,
    pub gross: f64,
    pub days: f64,
    pub energy: f64,
    pub hands: f64,
    pub today: f64,
    pub empty: f64,
}

/// What each reroll's 10 energy would earn otherwise, in PP: `today`'s,
/// from the next 10 energy on, and, when known, a whole `day`'s, its first
/// 10 energy's first. Without a day the run is taken as done at once, the
/// last of today's holding after it. With one, today's prices end with
/// today's energy and each later day starts again from `day`'s first; a
/// run may stop for the day and go on tomorrow, and each day it goes past
/// today the slot, empty meanwhile, is charged its rate.
#[derive(Clone, Copy)]
pub struct Costs<'a> {
    pub today: &'a [f64],
    pub day: Option<&'a [f64]>,
}

#[cfg(test)]
impl<'a> Costs<'a> {
    /// A run done at once at `today`'s costs.
    pub fn flat(today: &'a [f64]) -> Self {
        Costs { today, day: None }
    }
}

/// A price as a run reads it: below 0 counts as 0.
fn price(cost: f64) -> f64 {
    if cost.is_finite() { cost.max(0.0) } else { 0.0 }
}

/// One reroll of a run, `(price, bar)`: its hand is kept when its pick
/// clears the bar. `None`: the run stops for the day.
type Step = Option<(f64, f64)>;

/// How a run goes: `bar` is what rerolling on is worth with a hand in hand
/// (the bar it must clear), `today` the rerolls left today, then `day`
/// over and over, each one entered a day waited when `days`, charged
/// `wait`.
struct Plan {
    bar: f64,
    today: Vec<Step>,
    day: Vec<Step>,
    wait: f64,
    days: bool,
}

/// The picks' sums from each pick up, so a bar reads them in O(log n).
struct Sums {
    values: Vec<f64>,
    chance: Vec<f64>,
    worth: Vec<f64>,
    gross: Vec<f64>,
    days: Vec<f64>,
}

impl Sums {
    fn new(picks: &[RankedPick]) -> Sums {
        let n = picks.len();
        let mut sums = Sums {
            values: picks.iter().map(|x| x.value).collect(),
            chance: vec![0.0; n + 1],
            worth: vec![0.0; n + 1],
            gross: vec![0.0; n + 1],
            days: vec![0.0; n + 1],
        };
        for (i, x) in picks.iter().enumerate().rev() {
            sums.chance[i] = sums.chance[i + 1] + x.probability;
            sums.worth[i] = sums.worth[i + 1] + x.probability * x.value;
            sums.gross[i] = sums.gross[i + 1] + x.probability * x.gross;
            sums.days[i] = sums.days[i + 1] + x.probability * x.days;
        }
        sums
    }
    /// The first pick at or above `bar` (the picks run from the lowest).
    fn from(&self, bar: f64) -> usize {
        self.values.partition_point(|&v| v < bar)
    }
    /// The chance a pick clears `bar`, and its gross and days when it does.
    fn kept(&self, bar: f64) -> (f64, f64, f64) {
        let i = self.from(bar);
        (self.chance[i], self.gross[i], self.days[i])
    }
    /// E[max(X, bar)]: a new hand's pick, or `bar` when it falls short.
    fn best_of(&self, bar: f64) -> f64 {
        let i = self.from(bar);
        bar + self.worth[i] - bar * self.chance[i]
    }
}

impl FreshSet {
    /// How often the pick beats `bar`.
    pub fn beat(&self, bar: f64) -> f64 {
        self.picks.iter().fold(0.0, |a, x| if x.value > bar { a + x.probability } else { a })
    }
    /// What the pick is worth above `bar`, on average: E[(X - bar)+].
    fn above(&self, bar: f64) -> f64 {
        self.picks.iter().fold(0.0, |a, x| a + x.probability * (x.value - bar).max(0.0))
    }
    /// The bar where a new hand's pick is worth `cost` above it, E[(X -
    /// t)+] = cost: with a reroll at `cost` for as long as it takes, reroll
    /// while the pick is below it. A cost below 0 counts as 0.
    pub fn bar_at(&self, cost: f64) -> f64 {
        let cost = cost.max(0.0);
        // Down from the best pick, E[(X - t)+] runs on a line between two
        // picks: the chance above t, `chance`, times t, from `sum`.
        let (mut chance, mut sum) = (0.0, 0.0);
        for x in self.picks.iter().rev() {
            if sum - chance * x.value >= cost {
                return if chance > 0.0 { (sum - cost) / chance } else { x.value };
            }
            chance += x.probability;
            sum += x.probability * x.value;
        }
        if chance > 0.0 { (sum - cost) / chance } else { -cost }
    }
    /// A run of rerolls at `costs` from a hand in hand: the bar it must
    /// clear, and about how many rerolls and empty days it takes from a
    /// hand that doesn't.
    pub fn bar(&self, costs: Costs) -> Rerolls {
        let sums = Sums::new(&self.picks);
        let plan = self.plan(costs, &sums);
        let run = self.follow(&plan, &sums);
        Rerolls { bar: plan.bar, rerolls: run.hands, empty: run.empty }
    }
    /// Filling the slot from scratch at `costs` (see `Run`).
    pub fn run(&self, costs: Costs) -> Run {
        let sums = Sums::new(&self.picks);
        self.follow(&self.plan(costs, &sums), &sums)
    }
    /// The bars of a run at once at `costs`, C(0) to C(n - 1), the last
    /// holding on: the hand after `k` rerolls is kept when its pick clears
    /// C(k) = E[max(X, C(k + 1))] - the next reroll's cost, which falls as
    /// rerolls get dearer and from the last cost on is `bar_at`.
    fn bars(&self, costs: &[f64]) -> Vec<f64> {
        let n = costs.len().max(1);
        let tail = self.bar_at(costs.last().copied().unwrap_or(0.0));
        let mut bars = vec![tail; n];
        for k in (0..n - 1).rev() {
            let next = bars[k + 1];
            bars[k] = next + self.above(next) - costs[k].max(0.0);
        }
        bars
    }
    /// How a run at `costs` goes (see `Plan`). At once: hand j, from 1,
    /// costs the (j - 1)th cost and is kept when its pick clears C(j); from
    /// hand n on both hold. Over days: the bar with the next reroll at a
    /// place in a day is the better of rerolling there, E[max(X, the next
    /// place's bar)] - its price, and waiting for tomorrow, a day's start
    /// less the slot's rate; a day's start is where that settles.
    fn plan(&self, costs: Costs, sums: &Sums) -> Plan {
        let day = costs.day.filter(|d| !d.is_empty() && !self.picks.is_empty());
        let Some(day) = day else {
            let today = if costs.today.is_empty() { &[0.0][..] } else { costs.today };
            let bars = self.bars(today);
            let n = bars.len();
            return Plan {
                bar: bars[0],
                today: (0..n - 1).map(|k| Some((price(today[k]), bars[k + 1]))).collect(),
                day: vec![Some((price(today[n - 1]), bars[n - 1]))],
                wait: 0.0,
                days: false,
            };
        };
        let wait = self.rate.max(0.0);
        // The bars back from a list's end, where the run goes on tomorrow at
        // `after`; a later day's first reroll is never put off.
        let walk = |list: &[f64], after: f64, first: bool| {
            let mut next = after;
            let mut steps: Vec<Step> = vec![None; list.len()];
            for i in (0..list.len()).rev() {
                let go = sums.best_of(next) - price(list[i]);
                if go >= after || (i == 0 && !first) {
                    steps[i] = Some((price(list[i]), next));
                    next = go;
                } else {
                    next = after;
                }
            }
            (next, steps)
        };
        // A day's start S solves S = walk(day, S - wait): above it the walk
        // gives less, below more (its slope is the chance no hand clears all
        // day), between the mean pick less the first price and the best.
        let (mut lo, mut hi) =
            (sums.worth[0] - price(day[0]) - 1.0, sums.values[sums.values.len() - 1]);
        for _ in 0..200 {
            let mid = 0.5 * (lo + hi);
            if walk(day, mid - wait, false).0 > mid {
                lo = mid;
            } else {
                hi = mid;
            }
            if hi - lo <= 1e-12 * (1.0 + hi.abs()) {
                break;
            }
        }
        let after = 0.5 * (lo + hi) - wait;
        let (_, later) = walk(day, after, false);
        let (bar, today) = walk(costs.today, after, true);
        Plan { bar, today, day: later, wait, days: true }
    }
    /// A run from scratch along `plan`: today's rerolls, then days that
    /// repeat, so the rest is a geometric run of days.
    fn follow(&self, plan: &Plan, sums: &Sums) -> Run {
        // Down `steps` with `reach` of the chance still on: the gross, days,
        // energy and hands added, and the chance left on at the end.
        let pass = |steps: &[Step], mut reach: f64| {
            let (mut gross, mut days, mut energy, mut hands) = (0.0, 0.0, 0.0, 0.0);
            for &(cost, bar) in steps.iter().map_while(|s| s.as_ref()) {
                let (p, g, d) = sums.kept(bar);
                hands += reach;
                energy += reach * cost;
                gross += reach * g;
                days += reach * d;
                reach *= 1.0 - p;
            }
            (gross, days, energy, hands, reach)
        };
        let (mut gross, mut days, mut energy, mut hands, reach) = pass(&plan.today, 1.0);
        let today = hands;
        let mut empty = 0.0;
        let (g, d, e, h, left) = pass(&plan.day, 1.0);
        if reach > 0.0 {
            if left < 1.0 {
                let each = reach / (1.0 - left);
                gross += each * g;
                days += each * d;
                energy += each * e;
                hands += each * h;
                if plan.days {
                    empty = each;
                }
            } else {
                hands = f64::INFINITY;
                energy = f64::INFINITY;
                if plan.days {
                    empty = f64::INFINITY;
                }
            }
        }
        let waited = if plan.wait > 0.0 { plan.wait * empty } else { 0.0 };
        Run {
            value: gross - self.rate * days - energy - waited,
            gross,
            days,
            energy,
            hands,
            today,
            empty,
        }
    }
    /// What a scouted Recruit adds to filling the slot by rerolling at
    /// `costs` (see `run`): its hand is dealt from `scouted` (the same
    /// setting and rate, more Management), the rerolls after it as usual,
    /// and the energy is the same, E[max(Y, C)] - E[max(X, C)] with C the
    /// first hand's bar. Without costs, a hand taken as dealt: the scouted
    /// pick's mean over this one's.
    pub fn scout(&self, scouted: &FreshSet, costs: Costs) -> f64 {
        if costs.today.is_empty() && costs.day.is_none() {
            let mean =
                |set: &FreshSet| set.picks.iter().fold(0.0, |a, x| a + x.probability * x.value);
            return mean(scouted) - mean(self);
        }
        let sums = Sums::new(&self.picks);
        let plan = self.plan(costs, &sums);
        let first = plan.today.iter().chain(&plan.day).find_map(|s| s.map(|(_, bar)| bar));
        let bar = first.unwrap_or(plan.bar);
        scouted.above(bar) - self.above(bar)
    }
    pub fn summary(&self) -> Summary {
        Summary {
            best: self.best,
            gross: self.gross,
            days: self.days,
            rate: self.rate,
            average: self.average,
            coworkers: self.coworkers,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }
    fn setting() -> Setting {
        Setting { context: Context::default(), bonus: 0.2, happiness_loss: 0.0 }
    }

    #[test]
    fn management_moves_candidates_from_common() {
        let base = candidate_odds(0.0);
        for (got, want) in base.iter().zip([0.55, 0.25, 0.13, 0.05, 0.02]) {
            assert!(close(*got, want));
        }
        let ten = candidate_odds(10.0);
        for (got, want) in ten.iter().zip([0.35, 0.35, 0.19, 0.08, 0.03]) {
            assert!(close(*got, want));
        }
        // Common runs out; the rest still add up.
        let most = candidate_odds(40.0);
        assert_eq!(most[0], 0.0);
        assert!(close(most.iter().sum(), 1.0));
    }

    #[test]
    fn a_rarity_sets_the_stat_points_and_potential() {
        let mut random = Mulberry32 { state: 3 };
        for tier in &CFG.recruiting.tiers {
            for _ in 0..2000 {
                let stats = deal_stats(tier, &mut random);
                let total: f64 = stats.iter().sum();
                assert!(total >= tier.stat_points.min && total <= tier.stat_points.max);
                assert!(stats.iter().all(|&s| s >= Hire::MIN_STAT && s <= Hire::MAX_STAT));
            }
        }
        // A Legendary stat can go past 4.
        let legendary = &CFG.recruiting.tiers[Rarity::Legendary as usize];
        assert!((0..500).any(|_| deal_stats(legendary, &mut random)[0] > 4.0));
        let rare = rarity_mix(Some(Rarity::Rare), 0.0);
        assert!(close(average_stat(&rare), 3.5));
        let odds = potential_odds(&rare);
        assert!((5..=9).all(|k| close(odds[k], 0.2)));
        assert!(close(odds.iter().sum(), 1.0));
    }

    #[test]
    fn rare_and_up_roll_no_negative_trait() {
        let tables = OwnTablesBuilder::new(&setting()).run();
        for traits in &tables.traits {
            assert!(traits.rows.iter().any(|row| row.negative));
            for k in 0..1000 {
                let roll = k as f64 / 1000.0;
                assert!(!traits.roll(roll, false).negative);
            }
            assert!((0..1000).any(|k| traits.roll(k as f64 / 1000.0, true).negative));
        }
    }

    #[test]
    fn a_new_hands_trainings_are_priced_from_their_own_potentials_first_hand() {
        let builder = OwnTablesBuilder::new(&setting());
        let typical = RulesEmployee { production: 3.0, ..builder.typical_hire.clone() };
        let tables = builder.run();
        let age = (typical.age - Hire::MIN_AGE) as usize;
        let days = working_days(&typical);
        assert_eq!(tables.working_days[age], days);
        // The first hand's outlook per working day, its draw spent and the
        // potential its maximum.
        let per_day = |k: f64| {
            let e = first_hand(&typical, k);
            model_only(training_outlook(
                &e,
                &setting().context,
                &Price::Model,
                1.0,
                &Memo::default(),
            ))
            .value
                / days
        };
        let (low, high) = (per_day(5.0), per_day(8.0));
        // Part of it is a Health kick's day, at the end whenever
        // the card is taken.
        assert!(tables.whole_share > 0.001 && tables.whole_share < 0.1, "{}", tables.whole_share);
        assert!(high > low * 1.01, "the outlook rises with the potential: {low} to {high}");
        let near = |a: f64, b: f64| (a - b).abs() <= 1e-9 * b.abs().max(1.0);
        // At Production 3 and the typical Luck, the tables hold those two
        // outlooks, and a potential between or beyond takes their line.
        for (k, want) in [
            (5, low),
            (8, high),
            (6, low + (high - low) / 3.0),
            (10, low + (high - low) * 5.0 / 3.0),
        ] {
            let worked = 1.0 - tables.whole_share;
            let want_total = (0..k).fold(0.0, |a, j| a + want * (days - worked * j as f64));
            // At expectation 1 with no happiness (its wage is what the
            // happiness adds) and at their age, nothing moves the outlook.
            let r = typical.responsibility as usize;
            let wage = 1.0 + tables.happiness_wage[r];
            let got = tables.trainings(3, typical.luck as usize, r, age, k, 0.0, wage);
            assert!(near(got, want_total), "potential {k}: {got} against {want_total}");
        }
    }

    #[test]
    fn a_new_hands_trainings_move_with_the_candidates_wage_happiness_and_age() {
        let mut setting = setting();
        setting.happiness_loss = 4.0;
        let tables = OwnTablesBuilder::new(&setting).run();
        let hire = hire_employee(setting.bonus, setting.happiness_loss);
        // Each against the outlook of their own first hand. A cheap, happy
        // young candidate and a dear one: the typical hire's outlook alone
        // puts them about 40% under and 15% over.
        for (wage, responsibility, age, k) in [(0.7, 6.0, 20.0, 8), (1.2, 2.0, 31.0, 6)] {
            let happiness = hire_happiness(responsibility, setting.happiness_loss);
            let e = RulesEmployee {
                age,
                production: 3.0,
                luck: 2.0,
                responsibility,
                happiness: Some(happiness),
                bonus: with_happiness(setting.bonus, happiness),
                wage_expectation: wage,
                ..hire.clone()
            };
            let days = working_days(&e);
            let per_day = model_only(training_outlook(
                &first_hand(&e, k as f64),
                &setting.context,
                &Price::Model,
                1.0,
                &Memo::default(),
            ))
            .value
                / days;
            let want = (0..k).fold(0.0, |a, j| a + per_day * (days - j as f64));
            let a = (age - Hire::MIN_AGE) as usize;
            let got = tables.trainings(3, 2, responsibility as usize, a, k, 0.0, wage);
            assert!((got / want - 1.0).abs() < 0.1, "wage {wage}, age {age}: {got} against {want}");
        }
    }

    fn typed(rarity: Option<Rarity>, potential: Option<f64>, code: Option<&str>) -> Candidate {
        Candidate {
            age: 25.0,
            female: true,
            wage_pp: None,
            expectation: Some(1.0),
            production: Some(4.0),
            responsibility: Some(3.0),
            luck: Some(3.0),
            potential,
            trait_code: code.map(Code::of),
            trait_arg: None,
            rarity,
        }
    }

    #[test]
    fn the_card_counts_its_trait_and_potential() {
        let options = CandidateOptions {
            context: Context::default(),
            bonus: 0.2,
            happiness_loss: 0.0,
            alt: 0.1,
        };
        let seen = candidate_value(&typed(None, Some(7.0), Some("quickStudy")), &options);
        assert_eq!(seen.spread.len(), 1);
        assert!(close(seen.spread[0].value, seen.value));
        // A Rare's trait left out is any trait but a negative one.
        let rare = candidate_value(&typed(Some(Rarity::Rare), Some(7.0), None), &options);
        let common = candidate_value(&typed(Some(Rarity::Common), Some(7.0), None), &options);
        let rollable = |negatives: bool| {
            TRAITS
                .iter()
                .filter(|t| {
                    let r = t.rule();
                    r.weight > 0
                        && r.gender.is_none_or(|g| gender_name(g) == "female")
                        && (negatives || !is_negative(**t))
                })
                .count()
        };
        assert_eq!(rare.spread.len(), rollable(false));
        assert_eq!(common.spread.len(), rollable(true));
        // Potential left out is the rarity's range.
        let open = candidate_value(&typed(Some(Rarity::Rare), None, Some("quickStudy")), &options);
        assert_eq!(open.spread.len(), 5);
    }

    /// The hire `typed` builds, as `candidate_value` prices them: a known
    /// trait that adds no Production, so their wage is the card's.
    fn hired(c: &Candidate, o: &CandidateOptions) -> RulesEmployee {
        let responsibility = c.responsibility.unwrap();
        let happiness = hire_happiness(responsibility, o.happiness_loss);
        RulesEmployee {
            age: c.age,
            production: c.production.unwrap(),
            trait_production: 0.0,
            extra_production: 0.0,
            responsibility,
            luck: c.luck.unwrap(),
            bonus: with_happiness(o.bonus, happiness),
            happiness: Some(happiness),
            specialization: 0.0,
            wage_expectation: c.expectation.unwrap(),
            happiness_loss: o.happiness_loss,
            trainings_per_day: 1.0,
            traits: Some(Rc::from([])),
            ..RulesEmployee::default()
        }
    }

    #[test]
    fn a_candidates_trainings_are_priced_with_their_own_potential() {
        let options = CandidateOptions {
            context: Context::default(),
            bonus: 0.2,
            happiness_loss: 0.0,
            alt: 0.1,
        };
        let near = |a: f64, b: f64| (a - b).abs() <= 1e-9 * b.abs().max(1.0);
        let known = |k: f64| {
            candidate_value(&typed(Some(Rarity::Rare), Some(k), Some("quickStudy")), &options)
        };
        // Each potential's first hand: its draw spent, the maximum known.
        let hire = hired(&typed(Some(Rarity::Rare), None, Some("quickStudy")), &options);
        for k in [1.0_f64, 6.0, 15.0] {
            let e = RulesEmployee {
                potential_left: (k - 1.0).max(0.0),
                potential_max: Some(k),
                ..hire.clone()
            };
            let per = model_only(training_outlook(
                &e,
                &options.context,
                &Price::Model,
                1.0,
                &Memo::default(),
            ))
            .worth();
            let want =
                potential_value(&e, &options.context, k, options.alt, Some(per), &Memo::default());
            let got = known(k).potential;
            assert!(near(got, want), "potential {k}: {got} against {want}");
        }
        // An unknown potential is each one the rarity deals, by its chance.
        let odds = potential_odds(&rarity_mix(Some(Rarity::Rare), options.context.management));
        let mixed = odds
            .iter()
            .enumerate()
            .filter(|&(_, &p)| p > 0.0)
            .fold(0.0, |a, (k, &p)| a + p * known(k as f64).potential);
        let open = candidate_value(&typed(Some(Rarity::Rare), None, Some("quickStudy")), &options);
        assert!(near(open.potential, mixed), "{} against {mixed}", open.potential);
    }

    fn hand_at(rate: Rate, alt: f64) -> FreshSet {
        let setting = setting();
        let group = SetGroup { setting: &setting, weight: 1.0, coworkers: Default::default() };
        let options =
            FreshSetOptions { alt, slots: 3, draws: 6000, seed: 1, rate, management: 0.0 };
        fresh_set_of(vec![group], &options)
    }

    #[test]
    fn the_bar_is_where_a_new_hand_pays_for_its_reroll() {
        let set = hand_at(Rate::Slot, 0.5);
        let (cheap, dear) = (set.bar_at(0.2), set.bar_at(2.0));
        assert!((set.above(cheap) - 0.2).abs() < 1e-9);
        assert!((set.above(dear) - 2.0).abs() < 1e-9);
        assert!(cheap > dear);
        // A cost past a whole hand's worth: below every pick, E[X] - cost.
        let low = set.picks[0].value;
        let mean = set.picks.iter().fold(0.0, |a, x| a + x.probability * x.value);
        let huge = mean - low + 5.0;
        assert!((set.bar_at(huge) - (mean - huge)).abs() < 1e-9);
        // At one flat cost, the rerolls are one over the chance a hand clears.
        let run = set.bar(Costs::flat(&[0.2]));
        assert!(close(run.bar, cheap));
        assert!((run.rerolls - 1.0 / set.beat(cheap)).abs() < 1e-6);
    }

    #[test]
    fn rerolling_to_the_bar_raises_the_slots_rate() {
        let alt = 0.5;
        let one = hand_at(Rate::Slot, alt);
        let reroll = hand_at(Rate::Reroll, alt);
        assert!(reroll.rate > one.rate);
        // At the slot's rerolling rate, the bar at `alt` is 0.
        assert!(reroll.bar_at(alt).abs() < 1e-6);
        assert!((reroll.above(0.0) - alt).abs() < 1e-6);
    }

    #[test]
    fn dearer_rerolls_lower_the_bar() {
        let set = hand_at(Rate::Reroll, 0.5);
        let flat = set.bar(Costs::flat(&[0.5]));
        let rising = set.bar(Costs::flat(&[0.5, 0.5, 1.5, 3.0]));
        assert!(rising.bar < flat.bar);
        assert!(rising.rerolls < flat.rerolls);
        // Dear from the first reroll on is the dear cost's bar.
        let dear = set.bar(Costs::flat(&[3.0, 3.0]));
        assert!(close(dear.bar, set.bar_at(3.0)));
        // A cost list that stays flat matches one cost.
        let same = set.bar(Costs::flat(&[0.5, 0.5, 0.5]));
        assert!((same.bar - flat.bar).abs() < 1e-9);
        assert!((same.rerolls - flat.rerolls).abs() < 1e-6);
    }

    #[test]
    fn a_run_from_scratch_is_worth_the_bar() {
        let set = hand_at(Rate::Reroll, 0.5);
        for costs in [vec![0.5], vec![0.2, 0.5, 1.5, 3.0], vec![3.0]] {
            let run = set.run(Costs::flat(&costs));
            assert!((run.value - set.bar(Costs::flat(&costs)).bar).abs() < 1e-6, "{costs:?}");
            assert!(run.hands >= 1.0 && run.energy >= costs[0] - 1e-12);
        }
        // At one flat cost: one hand over the chance a hand clears the bar.
        let bar = set.bar_at(0.5);
        let run = set.run(Costs::flat(&[0.5]));
        assert!((run.hands - 1.0 / set.beat(bar)).abs() < 1e-6);
        assert!((run.energy - 0.5 * run.hands).abs() < 1e-9);
        // At the rerolling rate and `alt`, a run is worth 0 over the slot.
        assert!(run.value.abs() < 1e-6);
    }

    #[test]
    fn a_scouted_hand_is_worth_more() {
        let setting = setting();
        let hand = |management: f64, rate: Rate| {
            let group = SetGroup { setting: &setting, weight: 1.0, coworkers: Default::default() };
            let options =
                FreshSetOptions { alt: 0.1, slots: 3, draws: 6000, seed: 1, rate, management };
            fresh_set_of(vec![group], &options)
        };
        let boost = CFG.recruiting.recruiter_boost_levels;
        let plain = hand(0.0, Rate::Slot);
        assert!(hand(boost, Rate::Slot).gross > plain.gross);
        // A scout, at the plain hand's rate: worth most on a hand taken as
        // dealt, less where rerolls are cheap and the bar high.
        let scouted = hand(boost, Rate::Fixed(plain.rate));
        let dealt = plain.scout(&scouted, Costs::flat(&[]));
        let (dear, cheap) = (
            plain.scout(&scouted, Costs::flat(&[40.0])),
            plain.scout(&scouted, Costs::flat(&[10.0])),
        );
        assert!(dealt > dear && dear > cheap && cheap > 0.0, "{dealt} {dear} {cheap}");
        assert_eq!(plain.scout(&plain, Costs::flat(&[0.1])), 0.0);
    }

    #[test]
    fn a_run_over_days_waits_for_cheap_energy() {
        // A slot-day near three rerolls' worth, as in the game.
        let set = hand_at(Rate::Reroll, 20.0);
        // Two spare rerolls a day, then trainings at 120.
        let day = [20.0, 20.0, 120.0, 120.0, 120.0, 120.0, 120.0, 120.0];
        let at_once = set.bar(Costs::flat(&day));
        let days = Costs { today: &day, day: Some(&day) };
        let over = set.bar(days);
        // Waiting a day for tomorrow's spare energy beats the trainings.
        assert!(over.bar > at_once.bar, "{} {}", over.bar, at_once.bar);
        assert!(over.rerolls > at_once.rerolls);
        assert!(over.empty > 0.0 && at_once.empty == 0.0);
        let run = set.run(days);
        assert!((run.value - over.bar).abs() < 1e-6, "{} {}", run.value, over.bar);
        assert!(run.today <= 2.0 + 1e-9 && run.today < run.hands);
        assert!((run.empty - over.empty).abs() < 1e-9);
        // With nothing charged for the wait, every reroll is spare energy.
        let free = hand_at(Rate::Fixed(0.0), 20.0);
        let bar = free.bar(Costs { today: &day, day: Some(&day) }).bar;
        assert!((bar - free.bar_at(20.0)).abs() < 1e-6, "{bar} {}", free.bar_at(20.0));
    }

    #[test]
    fn a_day_at_one_price_only_charges_the_days_it_spills_into() {
        let set = hand_at(Rate::Reroll, 40.0);
        let flat = set.run(Costs::flat(&[40.0]));
        let day = [40.0; 24];
        let run = set.run(Costs { today: &day, day: Some(&day) });
        // Rarely past a day (about 12 rerolls a run here): a little less,
        // from the empty days alone.
        assert!(
            run.value <= flat.value + 1e-9 && run.value > flat.value - 20.0,
            "{} {}",
            run.value,
            flat.value
        );
        assert!(run.empty > 0.0 && run.empty < 0.2, "{}", run.empty);
        // Today's rerolls used up: the run starts tomorrow.
        let late = set.run(Costs { today: &[], day: Some(&day) });
        assert_eq!(late.today, 0.0);
        assert!(late.empty >= 1.0 && late.value < run.value);
    }

    #[test]
    fn dealt_candidates_follow_their_rarity_and_its_odds() {
        let dealt = deal_candidates(0.0, 40, 7);
        assert_eq!(dealt.len(), 5 * 40);
        let total = dealt.iter().fold(0.0, |a, d| a + d.weight);
        assert!((total - 1.0).abs() < 1e-9);
        for (rarity, tier) in Rarity::ALL.iter().zip(&CFG.recruiting.tiers) {
            let of: Vec<&Dealt> = dealt.iter().filter(|d| d.rarity == rarity.code()).collect();
            assert_eq!(of.len(), 40);
            for d in of {
                let points = d.production + d.luck + d.responsibility;
                assert!(points >= tier.stat_points.min && points <= tier.stat_points.max);
                assert!(d.potential >= tier.potential.min && d.potential <= tier.potential.max);
                assert!((Hire::MIN_AGE..=Hire::MAX_AGE).contains(&d.age));
                let t = Trait::from_code(d.trait_code).expect("a trait the table knows");
                assert!(tier.negative_traits || !is_negative(t));
                assert_eq!(d.arg.is_some(), t.rule().arg == crate::traits::ArgumentKind::Stat);
            }
        }
        // Management moves weight from Common to the rarer ones, and deals
        // the same candidates.
        let managed = deal_candidates(10.0, 40, 7);
        assert!(
            managed
                .iter()
                .zip(&dealt)
                .all(|(a, b)| a.production == b.production && a.trait_code == b.trait_code)
        );
        let common = |list: &[Dealt]| {
            list.iter().filter(|d| d.rarity == "common").fold(0.0, |a, d| a + d.weight)
        };
        assert!(common(&managed) < common(&dealt));
    }

    #[test]
    fn a_hand_of_known_values_picks_the_best_of_its_slots() {
        // Two candidates in three, one worth 10: a hand holds them with
        // 1 - (2/3)^3 = 19/27.
        let set = fresh_set_of_values(
            &[
                Weighed { value: 0.0, days: 30.0, weight: 1.0 },
                Weighed { value: 0.0, days: 30.0, weight: 1.0 },
                Weighed { value: 10.0, days: 20.0, weight: 1.0 },
            ],
            3,
        );
        let chances = set.picks.iter().fold(0.0, |a, x| a + x.probability);
        assert!((chances - 1.0).abs() < 1e-12);
        assert!((set.beat(5.0) - 19.0 / 27.0).abs() < 1e-12);
        assert!((set.best - 10.0 * 19.0 / 27.0).abs() < 1e-12);
        assert_eq!(set.rate, 0.0);
        // Equal weights give the drawn hand's chances.
        let even: Vec<Weighed> =
            (0..50).map(|k| Weighed { value: k as f64, days: 1.0, weight: 1.0 }).collect();
        let set = fresh_set_of_values(&even, 3);
        for (k, pick) in set.picks.iter().enumerate() {
            assert!((pick.probability - best_of_chance(k, 50, 3)).abs() < 1e-12);
        }
        // A bar at a reroll's cost: E[(X - bar)+] = cost.
        let run = set.bar(Costs::flat(&[2.0]));
        assert!((set.above(run.bar) - 2.0).abs() < 1e-9);
    }
}
