//! What a training outlook works out many times over, kept while it runs.
//!
//! An outlook prices hundreds of cards, now and again at each later hand,
//! and most of them leave the employee the same to the trait being valued.
//! Each value here is the answer to a `Question`, worked out from the
//! question alone and taken again only for an equal one: the figures are
//! the ones working it out again would give. A store lasts one outlook, or
//! the outlooks its owner runs in it (`sharing`), and goes with it.
//!
//! A question leaves out what its answer doesn't read (`Question::read`),
//! so that more of them are equal. Whatever isn't left out by name is part
//! of it, a new field of the employee or the context included. Should a rule
//! come to read what is left out, a checked build (`CHECKED`) stops there.

use std::cell::RefCell;
use std::hash::Hasher;
use std::rc::Rc;

use super::{
    Gained, coworker_shifts, moves_ordinary_production, null_as_zero, training_luck_sum,
    trait_value, unpaid_production,
};
use crate::hash::{FastHasher, FastMap};
use crate::model::{Code, Context, Held, RulesEmployee, Situation};
use crate::traits::Trait;

/// Whether what is skipped or taken from a store is worked out all the
/// same, and has to be equal to the bit: in the crate's tests, and in a
/// build with the `checked` feature. Never in the build the site ships.
pub const CHECKED: bool = cfg!(any(test, feature = "checked"));

/// Stops a checked build where a shortcut's figures aren't the ones worked
/// out in full.
pub fn check(what: &str, short: &[f64], full: &[f64]) {
    let bits = |v: &[f64]| v.iter().map(|x| x.to_bits()).collect::<Vec<_>>();
    if bits(short) != bits(full) {
        let text = format!("{what}: {short:?} by the shortcut, {full:?} in full");
        if cfg!(target_arch = "wasm32") {
            wasm_bindgen::throw_str(&text);
        }
        panic!("{text}");
    }
}

/// A value to keep, as all it is worked out from.
trait Question: Clone + PartialEq {
    type Answer: Clone;
    /// The question with only what its answer reads.
    fn read(self) -> Self;
    /// Equal questions give the same; others may.
    fn hash(&self) -> u64;
    fn answer(&self) -> Self::Answer;
    /// For `check`: which question it is, and the answer's figures.
    fn name(&self) -> String;
    fn figures(answer: &Self::Answer) -> Vec<f64>;
}

/// Questions answered, each with its answer.
type Answered<Q> = Vec<(Q, <Q as Question>::Answer)>;

/// The questions answered so far, by their hash.
struct Kept<Q: Question>(RefCell<FastMap<u64, Answered<Q>>>);

impl<Q: Question> Default for Kept<Q> {
    fn default() -> Self {
        Kept(RefCell::default())
    }
}

impl<Q: Question> Kept<Q> {
    fn answer(&self, asked: Q) -> Q::Answer {
        let whole = CHECKED.then(|| asked.clone());
        let asked = asked.read();
        let hash = asked.hash();
        let known = self.0.borrow().get(&hash).and_then(|list| {
            list.iter().find(|(q, _)| *q == asked).map(|(_, answer)| answer.clone())
        });
        let answer = known.unwrap_or_else(|| {
            let answer = asked.answer();
            self.0.borrow_mut().entry(hash).or_default().push((asked, answer.clone()));
            answer
        });
        if let Some(whole) = whole {
            check(&whole.name(), &Q::figures(&answer), &Q::figures(&whole.answer()));
        }
        answer
    }
}

/// The values outlooks share.
#[derive(Default)]
pub struct Shared {
    gained: Kept<GainedTrait>,
    held: Kept<ComparingTrait>,
    coworkers: Kept<CoworkerShifts>,
}

thread_local! {
    static SHARED: RefCell<Option<Rc<Shared>>> = const { RefCell::new(None) };
}

/// Runs `f` with these values kept in `shared`, then as before.
pub fn sharing<T>(shared: &Rc<Shared>, f: impl FnOnce() -> T) -> T {
    let before = SHARED.with(|s| s.replace(Some(shared.clone())));
    let out = f();
    SHARED.with(|s| s.replace(before));
    out
}

/// Runs `f` with these values kept: in the store of the `sharing` it runs
/// in, else in one of its own.
pub fn sharing_here<T>(f: impl FnOnce() -> T) -> T {
    match current() {
        Some(_) => f(),
        None => sharing(&Rc::default(), f),
    }
}

fn current() -> Option<Rc<Shared>> {
    SHARED.with(|s| s.borrow().clone())
}

/// A context, its situation compared by the handle first.
#[derive(Clone)]
struct InContext(Context);

impl PartialEq for InContext {
    fn eq(&self, other: &InContext) -> bool {
        let (a, b) = (&self.0, &other.0);
        if !Rc::ptr_eq(&a.situation, &b.situation) {
            return a == b;
        }
        let bare = super::default_situation();
        Context { situation: bare.clone(), ..a.clone() } == Context { situation: bare, ..b.clone() }
    }
}

/// A situation, the same only by its handle.
#[derive(Clone)]
struct ThisSituation(Rc<Situation>);

impl PartialEq for ThisSituation {
    fn eq(&self, other: &ThisSituation) -> bool {
        Rc::ptr_eq(&self.0, &other.0)
    }
}

/// The employee as a trait's value reads them: the potential left out.
fn without_potential(e: RulesEmployee) -> RulesEmployee {
    RulesEmployee { potential_left: 0.0, potential_max: None, ..e }
}

/// `e` with only the held traits `read` picks.
fn with_traits_read(mut e: RulesEmployee, read: impl Fn(&Held) -> bool) -> RulesEmployee {
    if !e.traits().iter().all(&read) {
        e.traits = Some(e.traits().iter().filter(|h| read(h)).cloned().collect());
    }
    e
}

/// The traits that move the Production coworkers are compared by, and those
/// that compare it.
fn of_production(t: Trait) -> bool {
    moves_ordinary_production(t) || unpaid_production(t)
}

/// A hash of `t` and the numbers and traits that tell employees apart.
fn hash_of(t: Option<Trait>, e: &RulesEmployee) -> u64 {
    let code = |t: Option<Trait>| t.map_or(u8::MAX, |t| t as u8);
    let mut h = FastHasher::default();
    h.write_u8(code(t));
    let luck = training_luck_sum(e);
    for x in [e.age, e.production, e.trait_production, luck, e.responsibility, e.wage_expectation] {
        h.write_u64(x.to_bits());
    }
    for held in e.traits() {
        h.write_u8(code(held.code.known()));
    }
    h.finish()
}

/// What a trait gained is worth to the employee without it.
#[derive(Clone, PartialEq)]
struct GainedTrait {
    gained: Trait,
    employee: RulesEmployee,
    context: InContext,
}

impl Question for GainedTrait {
    type Answer = Gained;

    /// Without the potential, with the Luck only where the trait finds
    /// toolboxes, and with only the held traits its value depends on.
    fn read(self) -> Self {
        use Trait::*;
        let t = self.gained;
        let finds = matches!(t, Gambler | Burnout | DiamondInTheRough | Scavenger | Salvager);
        let read = |h: &Held| {
            h.code.known().is_none_or(|x| {
                x == t
                    || of_production(t) && of_production(x)
                    || finds && matches!(x, Scavenger | Salvager)
                    || t == Climber && matches!(x, Greedy | Modest)
            })
        };
        let mut e = with_traits_read(without_potential(self.employee), read);
        e.training_luck = finds.then(|| training_luck_sum(&e));
        e.luck = 0.0;
        GainedTrait { employee: e, ..self }
    }

    fn hash(&self) -> u64 {
        hash_of(Some(self.gained), &self.employee)
    }

    fn answer(&self) -> Gained {
        let code = Code::Known(self.gained);
        Gained::of(&trait_value(
            &code,
            &self.employee,
            &self.context.0,
            None,
            /* held */ false,
        ))
    }

    fn name(&self) -> String {
        format!("{} gained", self.gained.code())
    }

    fn figures(answer: &Gained) -> Vec<f64> {
        answer.value.into_iter().chain([answer.team]).collect()
    }
}

/// What a trait that compares the employee with coworkers (`COMPARING`) is
/// worth to its holder; 0 for one not priced.
#[derive(Clone, PartialEq)]
struct ComparingTrait {
    held: Held,
    employee: RulesEmployee,
    context: InContext,
}

impl Question for ComparingTrait {
    type Answer = f64;

    /// Without the employee's Luck and potential.
    fn read(self) -> Self {
        ComparingTrait { employee: as_compared(self.employee), ..self }
    }

    fn hash(&self) -> u64 {
        hash_of(self.held.code.known(), &self.employee)
    }

    fn answer(&self) -> f64 {
        let Held { code, arg } = &self.held;
        let of =
            trait_value(code, &self.employee, &self.context.0, arg.clone(), /* held */ true);
        null_as_zero(of.value)
    }

    fn name(&self) -> String {
        format!("{} held", self.held.code.known().map_or("a trait", Trait::code))
    }

    fn figures(answer: &f64) -> Vec<f64> {
        vec![*answer]
    }
}

fn as_compared(e: RulesEmployee) -> RulesEmployee {
    RulesEmployee { luck: 0.0, training_luck: None, training_boost: false, ..without_potential(e) }
}

/// What the employee being `after` does to each coworker's traits among
/// `counted` (`coworker_shifts`).
#[derive(Clone, PartialEq)]
struct CoworkerShifts {
    counted: &'static [Trait],
    after: RulesEmployee,
    situation: ThisSituation,
}

impl Question for CoworkerShifts {
    type Answer = Rc<[f64]>;

    /// The Production, with the traits that move or compare it (a coworker
    /// is stronger beside a stronger Mentor), the wage it is paid at, the
    /// days they work, and their nationality.
    fn read(self) -> Self {
        let read = |h: &Held| h.code.known().is_none_or(of_production);
        let after = RulesEmployee {
            responsibility: 0.0,
            extra_production: 0.0,
            bonus: 0.0,
            specialization: 0.0,
            happiness_loss: 0.0,
            happiness: None,
            wage: None,
            negotiation_expectation: None,
            climber_raise: None,
            health_kick_years: 0.0,
            study_buddy_gain: 0.0,
            contract_days: 0.0,
            ..as_compared(self.after)
        };
        CoworkerShifts { after: with_traits_read(after, read), ..self }
    }

    fn hash(&self) -> u64 {
        hash_of(None, &self.after)
    }

    fn answer(&self) -> Rc<[f64]> {
        coworker_shifts(&self.after, &self.situation.0, self.counted).into()
    }

    fn name(&self) -> String {
        "the coworkers' comparing traits".into()
    }

    fn figures(answer: &Rc<[f64]>) -> Vec<f64> {
        answer.to_vec()
    }
}

/// The answer kept in the store `of` picks, or worked out where none is
/// open.
fn kept<Q: Question>(asked: Q, of: impl Fn(&Shared) -> &Kept<Q>) -> Q::Answer {
    match current() {
        Some(shared) => of(&shared).answer(asked),
        None => asked.answer(),
    }
}

/// `trait_value` of trait `t`, gained.
pub fn gained_value(t: Trait, e: &RulesEmployee, ctx: &Context) -> Gained {
    let asked = GainedTrait { gained: t, employee: e.clone(), context: InContext(ctx.clone()) };
    kept(asked, |shared| &shared.gained)
}

/// `trait_value` of the comparing trait `t`, held; 0 for one not priced.
pub fn comparing_value(t: &Held, e: &RulesEmployee, ctx: &Context) -> f64 {
    let asked =
        ComparingTrait { held: t.clone(), employee: e.clone(), context: InContext(ctx.clone()) };
    kept(asked, |shared| &shared.held)
}

/// `coworker_shifts` of the comparing traits `counted`.
pub fn shifts_of(
    after: &RulesEmployee,
    situation: &Rc<Situation>,
    counted: &'static [Trait],
) -> Rc<[f64]> {
    let situation = ThisSituation(situation.clone());
    kept(CoworkerShifts { counted, after: after.clone(), situation }, |shared| &shared.coworkers)
}

#[cfg(test)]
mod tests {
    use super::super::*;
    use super::*;
    use crate::model::{Coworker, Peer, ProductionEvent};

    fn held(t: Trait) -> Held {
        Held { code: Code::Known(t), arg: None }
    }

    /// An employee with something in every field: one a question leaves out
    /// can't be read unseen. A new field needs a value here too, one that
    /// isn't its default.
    fn employee(traits: &[Trait]) -> RulesEmployee {
        let event = ProductionEvent { delta: 3.0, hours_left: 50.0 };
        RulesEmployee {
            age: 29.0,
            retire_in_days: Some(27.5),
            production: 5.0,
            trait_production: 2.0,
            extra_production: 1.0,
            responsibility: 3.0,
            luck: 4.0,
            training_luck: Some(6.0),
            training_boost: true,
            bonus: 0.4,
            specialization: 4.0,
            wage_expectation: 0.9,
            happiness: Some(60.0),
            happiness_loss: 3.0,
            potential_left: 6.0,
            potential_max: Some(8.0),
            trainings_per_day: 2.0,
            wage: Some(0.2),
            negotiation_expectation: Some(1.1),
            climber_raise: Some(0.02),
            events: Rc::from([event]),
            tool_events: Rc::from([ProductionEvent { delta: -5.0, hours_left: 90.0 }]),
            traits: Some(traits.iter().map(|&t| held(t)).collect()),
            nationality: Some(Rc::from("home")),
            health_kick_years: 1.0,
            study_buddy_gain: 1.0,
            contract_days: 6.0,
            away_hours: 5.0,
            missed_days: -1.0,
            study_buddy_given: Rc::from([(Rc::from("0"), 1.0)]),
        }
    }

    fn peer(e: &RulesEmployee, situation: Option<Rc<Situation>>, is_self: bool) -> Peer {
        Peer {
            production: e.production,
            wage_pp: Some(wage_pp(e)),
            model: Some(Rc::new(e.clone())),
            situation,
            is_self,
            female: Some(false),
        }
    }

    /// A context beside two coworkers who hold the comparing traits.
    fn among_comparers() -> Context {
        among([
            &[Trait::Rival, Trait::PrimaDonna, Trait::LuckyCharm],
            &[Trait::Mentor, Trait::Envious],
        ])
    }

    /// A context beside two coworkers who hold these traits, the second
    /// back at work in a day and a half.
    fn among(traits: [&[Trait]; 2]) -> Context {
        let first = RulesEmployee {
            production: 6.0,
            wage_expectation: 1.0,
            age: 45.0,
            ..employee(traits[0])
        };
        let second = RulesEmployee {
            production: 8.0,
            wage_expectation: 0.8,
            age: 58.0,
            away_hours: 36.0,
            ..employee(traits[1])
        };
        let context = |peers: Vec<Peer>, models: Option<Rc<[Coworker]>>| Context {
            toolbox_value: 50.0,
            future_training: true,
            situation: Rc::new(Situation {
                coworkers: peers.len() as f64,
                coworker_ids: (0..peers.len()).map(|i| Rc::from(i.to_string())).collect(),
                peers: Some(peers.into()),
                coworker_models: models,
                storage_full: true,
                tenure_days: 12.0,
                engine_daily_prod: 40.0,
                income_tax: 25.0,
                ..Situation::default()
            }),
            ..Context::default()
        };
        let beside = |own: &RulesEmployee, other: &RulesEmployee| Coworker {
            employee: Rc::new(own.clone()),
            context: Rc::new(context(
                vec![peer(&employee(&[]), None, true), peer(other, None, false)],
                None,
            )),
            held_values: Default::default(),
        };
        let models = Rc::from([beside(&first, &second), beside(&second, &first)]);
        context(vec![peer(&first, None, false), peer(&second, None, false)], Some(models))
    }

    // Every trait gained beside each other one held: `check` stops at one
    // that reads what its question leaves out.
    #[test]
    fn a_gained_trait_reads_only_its_question() {
        let ctx = among_comparers();
        sharing_here(|| {
            for &t in TRAITS {
                for &h in TRAITS {
                    gained_value(t, &employee(&[h]), &ctx);
                }
            }
        });
    }

    // The same for the traits that compare employees: the holder's own, and
    // the coworkers'.
    #[test]
    fn a_comparing_trait_reads_only_its_question() {
        let ctx = among_comparers();
        let shifts = |e: &RulesEmployee| shifts_of(e, &ctx.situation, &COMPARING);
        sharing_here(|| {
            for &h in TRAITS {
                shifts(&employee(&[h]));
                for t in COMPARING {
                    comparing_value(&held(t), &employee(&[t, h]), &ctx);
                }
            }
            let stronger = RulesEmployee { production: 9.0, ..employee(&[]) };
            assert_ne!(shifts(&stronger), shifts(&employee(&[])), "the Rival is outdone");
        });
    }

    // Cards that give a trait that compares, beside coworkers without one,
    // are compared: with another trait gained beside it, or one taken away.
    #[test]
    fn a_card_that_gives_a_comparing_trait_is_not_skipped() {
        let ctx = among([&[Trait::Modest], &[]]);
        let priced = |e: &RulesEmployee, c: &Card| card_value(e, c, &ctx, 1.0, &Memo::default());
        for given in COMPARING.map(Code::Known) {
            for other in TRAITS.iter().map(|&t| Code::Known(t)).filter(|t| *t != given) {
                let codes = Some(Rc::from([given.clone(), other.clone()]));
                priced(&employee(&[]), &Card { codes, ..Card::new(Kind::HabitPair) });
                let (code, to) = (Some(other.clone()), Some(given.clone()));
                let e = employee(&[other.known().unwrap()]);
                priced(&e, &Card { code, to, ..Card::new(Kind::Mentoring) });
            }
        }
    }

    // A question that leaves out what its answer reads stops a checked
    // build, asked for the first time or again.
    #[test]
    #[should_panic(expected = "the wage")]
    fn a_question_that_leaves_out_too_much_is_caught() {
        #[derive(Clone, PartialEq)]
        struct Wage(RulesEmployee);
        impl Question for Wage {
            type Answer = f64;
            fn read(self) -> Self {
                Wage(RulesEmployee { wage_expectation: 0.0, ..self.0 })
            }
            fn hash(&self) -> u64 {
                0
            }
            fn answer(&self) -> f64 {
                wage_pp(&self.0)
            }
            fn name(&self) -> String {
                "the wage".into()
            }
            fn figures(answer: &f64) -> Vec<f64> {
                vec![*answer]
            }
        }
        Kept::default().answer(Wage(employee(&[])));
    }

    // Outlooks of made-up people beside made-up coworkers, every value and
    // skipped card of them checked, are the ones without a store; and one at
    // another potential takes the same gained traits' values.
    #[test]
    fn an_outlook_is_the_same_with_its_values_kept() {
        let ctx = among_comparers();
        let at = |potential: f64, traits: &[Trait]| RulesEmployee {
            potential_left: potential - 1.0,
            potential_max: Some(potential),
            ..employee(traits)
        };
        let outlook = |e: &RulesEmployee, ctx: &Context| {
            let quoted = |quote: &Quote| outlook_quoted(e, ctx, quote, 1.0, &Memo::default());
            let o = model_only(price_with(&Price::Model, quoted));
            [o.value, o.apart.team, o.apart.whole].map(f64::to_bits)
        };
        for traits in [&[][..], &[Trait::Rival, Trait::Jinx], &[Trait::Envious, Trait::Salvager]] {
            let shared = Rc::new(Shared::default());
            let kept = || shared.gained.0.borrow().values().map(Vec::len).sum::<usize>();
            let (low, high) = (at(5.0, traits), at(8.0, traits));
            assert_eq!(sharing(&shared, || outlook(&low, &ctx)), outlook(&low, &ctx));
            let first = kept();
            assert_eq!(sharing(&shared, || outlook(&high, &ctx)), outlook(&high, &ctx));
            assert!(first > 0 && kept() < 2 * first, "{first} kept, then {}", kept());
        }
        // Beside coworkers who compare nothing, known or not, where cards
        // are skipped.
        let unknown = Context { future_training: true, ..Context::default() };
        for quiet in [unknown, among([&[Trait::Laborer], &[]])] {
            for pair in TRAITS.chunks(2) {
                let e = at(4.0, pair);
                assert_eq!(sharing_here(|| outlook(&e, &quiet)), outlook(&e, &quiet));
            }
        }
    }
}
