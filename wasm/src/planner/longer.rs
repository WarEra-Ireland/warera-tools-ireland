//! Searching longer from a finished plan.
//!
//! `Search::step` takes the best change there is until none pays, so it
//! ends on a plan no single change improves, though another may be better.
//! A run (`Search::look`) forces a change or a few on the plan, which may
//! lose: someone back where they work today, two people swapped, a product
//! switched, or another set of companies running. It lets the rest of the
//! plan settle around it, then lets the search go on as usual, and keeps
//! what it ends on only if that is worth the steps it takes.
//!
//! A run depends on the plan it starts from and its number alone, so runs
//! can be shared between workers and give what one worker would have found.
//! Everything worked out on the way stays for the next run, which is what
//! makes runs short.

use super::{
    Accepted, Candidate, CandidateKey, Change, CompanySwitch, FastMap, LastHandoffs, Placement,
    Priced, ProductMoney, Report, Retool, Search, Step, StepShare, SwapTools, SwitchGain, churn,
    sort_list,
};
use crate::check::{ArrangementEntry, Assignment, validate};
use crate::fresh::Mulberry32;
use crate::project::intern;
use crate::snapshot::Snapshot;
use serde::Deserialize;
use std::rc::Rc;

/// The most projections kept from one run to the next: about 60 MB with
/// what else is worked out from them. More made no search better.
const KEPT_PROJECTIONS: f64 = 10_000.0;
/// How many changes a run forces, by its number: more of them reach plans
/// further away, and one alone is likelier to pay.
const FORCED: [usize; 4] = [1, 1, 2, 3];
/// Of the goods a company could make, the likeliest ones a run switches to.
const GOODS_TRIED: usize = 6;
/// How often a run may take back switches that pay at today's prices only.
const TAKEN_BACK: usize = 3;

/// The parts of a plan (`recommend`'s result) a search goes on from. One
/// without `steps` says only where everyone goes (`Search::take_up`).
#[derive(Deserialize)]
pub struct PlanInput {
    arrangement: Vec<Assignment>,
    switched: Option<Vec<SwitchedInput>>,
    running: Option<RunningInput>,
    steps: Option<Vec<StepInput>>,
}
#[derive(Deserialize)]
struct SwitchedInput {
    company: String,
    product: String,
}
#[derive(Deserialize)]
struct RunningInput {
    enabled: Vec<String>,
    disabled: Vec<String>,
}
#[derive(Deserialize)]
struct StepInput {
    employees: Vec<String>,
    company: Option<String>,
    disable: Option<String>,
    enable: Option<String>,
}

/// The change a run forces on a plan.
#[derive(Clone, Copy)]
enum Forced {
    /// Someone the plan moves goes back where they work today.
    Back,
    /// Two people swap companies.
    Swap,
    /// A company makes another good.
    Switch,
    /// A company is enabled, in another's place when no more may run.
    Run,
}

/// What a run keeps still while the plan settles around what it forced.
pub(super) struct Held {
    pub(super) people: Vec<bool>,
    pub(super) places: Vec<bool>,
    /// The search ends once no change its screen ranks high gains.
    pub(super) settling: bool,
}

impl Held {
    pub(super) fn none(people: usize, places: usize) -> Held {
        Held { people: vec![false; people], places: vec![false; places], settling: false }
    }
}

/// A plan to go back to, and what another is weighed against.
struct Standing {
    assignment: Vec<Placement>,
    holder: Vec<Option<usize>>,
    roster: Vec<Vec<usize>>,
    company_at: Vec<usize>,
    takes_tool: Vec<bool>,
    moved_by: Vec<Option<usize>>,
    switched_by: Vec<Option<usize>>,
    toggled_by: Vec<Option<usize>>,
    switched: Vec<CompanySwitch>,
    reports: Vec<Report>,
    accepted: usize,
    value: f64,
    money: Vec<ProductMoney>,
    asked: f64,
}

fn pick<T: Copy>(random: &mut Mulberry32, list: &[T]) -> Option<T> {
    // Drawn even from an empty list, so later picks don't shift.
    let at = (random.next() * list.len() as f64) as usize;
    list.get(at).copied()
}

impl Search {
    /// Goes on from `plan`, one of `snapshot`'s: false if it isn't valid.
    pub fn go_on_from(&mut self, snapshot: &Snapshot, plan: &PlanInput) -> bool {
        let slot_of = |s: &Search, id: &str| {
            s.env.planned.iter().copied().find(|&c| *s.env.plan.companies[c].id == *id)
        };
        let places = self.env.plan.company_count;
        (self.switched_by, self.toggled_by) = (vec![None; places], vec![None; places]);
        self.moved_by = vec![None; self.env.plan.people.len()];
        (self.switched, self.reports, self.accepted) = Default::default();
        for slot in self.env.planned.clone() {
            self.env.company_at[slot] = slot;
        }
        for (at, step) in plan.steps.iter().flatten().enumerate() {
            for id in &step.employees {
                if let Some(e) = self.env.plan.employee_ids.iter().position(|x| **x == **id) {
                    self.moved_by[e] = Some(at);
                }
            }
            for id in [&step.disable, &step.enable].into_iter().flatten() {
                if let Some(slot) = slot_of(self, id) {
                    self.toggled_by[slot] = Some(at);
                }
            }
            if let Some(slot) = step.company.as_ref().and_then(|id| slot_of(self, id)) {
                self.switched_by[slot] = Some(at);
            }
        }
        if let Some(running) = &plan.running {
            for (ids, on) in [(&running.enabled, true), (&running.disabled, false)] {
                for id in ids {
                    let Some(slot) = slot_of(self, id) else { return false };
                    let Some(records) = self.env.on_off(slot) else { return false };
                    self.env.company_at[slot] = if on { records.on } else { records.off };
                }
            }
        }
        for x in plan.switched.iter().flatten() {
            let Some(slot) = slot_of(self, &x.company) else { return false };
            let product = intern(&x.product);
            if self.switches.is_none() {
                return false;
            }
            let Some(company) = self.variant(slot, product) else { return false };
            self.env.company_at[slot] = company;
            self.switched.push(CompanySwitch { slot, product });
        }
        let entries = ArrangementEntry::read(snapshot, &plan.arrangement);
        if !validate(&self.env, &entries).is_empty() {
            return false;
        }
        for x in &entries {
            let place = (self.env.plan.companies.iter()).position(|c| c.record.id == x.company);
            if let (Some(e), Some(place)) = (x.employee, place) {
                let slot = self.env.plan.companies[place].slot;
                self.assignment[e] = Placement { company: Some(slot), tool: x.tool_at };
            }
        }
        self.holder.fill(None);
        for (e, placement) in self.assignment.iter().enumerate() {
            if let Some(t) = placement.tool {
                self.holder[t] = Some(e);
            }
        }
        for place in &mut self.roster {
            place.clear();
        }
        for &e in &self.people {
            if let Some(slot) = self.assignment[e].company {
                self.roster[slot].push(e);
            }
        }
        for slot in 0..places {
            self.takes_tool[slot] =
                self.env.is_planned[slot] && self.env.takes_tool(self.env.company_at[slot]);
            self.composition[slot] += 1;
        }
        self.refresh();
        true
    }

    /// Run `run` from the plan the search stands on: whether it found a
    /// better one, which the search then stands on instead.
    pub fn look(&mut self, run: u32) -> bool {
        self.start_run();
        let before = self.standing();
        let found = self.look_from(&before, run);
        self.held.people.fill(false);
        self.held.places.fill(false);
        self.held.settling = false;
        if found {
            self.tell();
        } else {
            self.back_to(before);
        }
        found
    }

    /// Goes to `wanted`, where another plan has everyone, lets the search go
    /// on from there, and keeps what it ends on if that is better than the
    /// plan it stood on. Whether it did; if not, it goes on from no plan
    /// until `go_on_from`.
    pub fn take_up(&mut self, snapshot: &Snapshot, wanted: &PlanInput) -> bool {
        self.start_run();
        let before = self.standing();
        if !self.go_on_from(snapshot, wanted) {
            return false;
        }
        // Which change led to what isn't known: one led to all of it.
        for e in self.people.clone() {
            self.moved_by[e] = (!self.at_home(e)).then_some(0);
        }
        for slot in self.env.planned.clone() {
            self.toggled_by[slot] = self.env.toggled(self.env.company_at[slot]).then_some(0);
        }
        for CompanySwitch { slot, .. } in &self.switched {
            self.switched_by[*slot] = Some(0);
        }
        self.settle();
        let found = self.finish(&before);
        if found {
            self.tell();
        }
        found
    }

    fn start_run(&mut self) {
        if self.env.misses > KEPT_PROJECTIONS {
            self.forget();
        }
        // Counted from the run's start, as the order a round weighs its
        // changes in starts from it.
        self.rounds = 0;
        self.ripple.clear();
        self.handed = LastHandoffs::default();
        (self.limited, self.stopped) = (false, "converged");
    }

    fn look_from(&mut self, before: &Standing, run: u32) -> bool {
        // Spread over the generator's range: runs count up from 1.
        let mut random = Mulberry32::new(run.wrapping_mul(0x9E37_79B1));
        let mut forced = false;
        for _ in 0..FORCED[run as usize % FORCED.len()] {
            forced |= self.force(&mut random).is_some();
        }
        if !forced {
            return false;
        }
        self.settle();
        self.held.people.fill(false);
        self.held.places.fill(false);
        self.settle();
        // Most runs come back to the same plan or to a worse one. Weighing
        // every change once more, as the search does before it ends, rarely
        // makes those better and takes most of a run.
        self.better_than(before) && self.finish(before)
    }

    /// Lets the search go on until nothing gains, and takes back switches
    /// that don't pay. Whether the plan it ends on is better than `before`.
    fn finish(&mut self, before: &Standing) -> bool {
        self.go_on();
        for _ in 0..TAKEN_BACK {
            if !self.take_back(before) {
                return self.better_than(before);
            }
            self.go_on();
        }
        false
    }

    /// Changes the screen ranks high, until none gains.
    fn settle(&mut self) {
        self.held.settling = true;
        self.go_on();
        self.held.settling = false;
    }
    fn go_on(&mut self) {
        (self.done, self.stuck, self.full) = (false, false, false);
        while self.step() {}
    }

    /// Drops what earlier runs worked out.
    fn forget(&mut self) {
        self.env.reset_projector();
        self.env.needs_cache = FastMap::default();
        self.memo = FastMap::default();
        self.screen_values = FastMap::default();
        self.earlier = FastMap::default();
        self.best_values = FastMap::default();
        self.alone_values = FastMap::default();
    }

    // --- What a plan is worth ---

    fn plan_value(&self) -> f64 {
        let whole = |&s: &usize| self.value[s] + self.env.base(self.env.company_at[s]).value;
        self.env.planned.iter().map(whole).sum()
    }

    /// What the plan's output sells for, by good.
    fn plan_money(&self) -> Vec<ProductMoney> {
        let mut out: Vec<ProductMoney> = Vec::new();
        for &slot in &self.env.planned {
            let company = self.env.company_at[slot];
            let record = &self.env.plan.companies[company].record;
            let base = self.env.base(company).production_points * record.margin;
            let (product, money) = (record.product, self.money[slot] + base);
            match out.iter_mut().find(|x| x.product == product) {
                Some(x) => x.money += money,
                None => out.push(ProductMoney { product, money }),
            }
        }
        out
    }

    /// The minimum gains the plan's steps ask for, a tool given to someone
    /// who stays being one.
    fn plan_asks(&self) -> f64 {
        let steps: f64 = self.steps().iter().map(|step| self.step_asks(step)).sum();
        let given = |&&e: &&usize| {
            let tool = self.assignment[e].tool;
            self.at_home(e) && tool.is_some() && tool != self.env.plan.equipped[e]
        };
        steps + self.people.iter().filter(given).count() as f64 * self.floor
    }
    fn step_asks(&self, step: &Step) -> f64 {
        let recently = |age: f64| age < churn::RECENT_HOURS;
        let moved =
            |list: &[usize]| list.iter().any(|&e| recently(self.env.plan.people[e].move_age_hours));
        let recent = match step {
            Step::Move { people, .. } => moved(people),
            Step::Swap { ring } => moved(ring),
            Step::Switch { slot, .. } => {
                recently(self.env.plan.companies[self.env.company_at[*slot]].switched_age)
            }
            Step::Run { .. } => false,
        };
        if recent { churn::RECENT_FACTOR * self.floor } else { self.floor }
    }

    /// Whether the plan gains on `before`, after the margin for prices, and
    /// at least the minimum gain more for each step it adds. That the whole
    /// of a longer search gains the minimum is its caller's to ask: small
    /// gains on the way lead to larger ones.
    fn better_than(&self, before: &Standing) -> bool {
        let gain = self.plan_value() - before.value;
        if self.options.min_max {
            return gain > 1e-7;
        }
        let mut change = self.plan_money();
        for x in &before.money {
            match change.iter_mut().find(|y| y.product == x.product) {
                Some(y) => y.money -= x.money,
                None => change.push(ProductMoney { product: x.product, money: -x.money }),
            }
        }
        let exposure: f64 = change.iter().map(|x| x.money.abs()).sum();
        let need = (self.plan_asks() - before.asked).max(1e-7);
        gain > need && gain - churn::PRICE_UNCERTAINTY * exposure > need
    }

    // --- The change a run forces ---

    /// Forces a change on the plan and holds what it changed. None when it
    /// picked one that can't be made.
    fn force(&mut self, random: &mut Mulberry32) -> Option<()> {
        let mut kinds = Vec::new();
        if self.options.allow_moves {
            kinds.extend([Forced::Back, Forced::Back, Forced::Swap, Forced::Swap]);
        }
        if self.switches.is_some() {
            kinds.push(Forced::Switch);
        }
        if self.env.planned.iter().any(|&s| self.env.running.is_some() && !self.env.runs(s)) {
            kinds.push(Forced::Run);
        }
        let kind = pick(random, &kinds)?;
        if let Forced::Run = kind {
            let c = self.force_run(random)?;
            self.accept(c);
            return Some(());
        }
        let mut c = match kind {
            Forced::Back => self.force_back(random)?,
            Forced::Swap => self.force_swap(random)?,
            Forced::Switch | Forced::Run => self.force_switch(random)?,
        };
        let gain = self.score(&c.changes, &c.key, c.retool, /* bound */ false).gain?;
        self.price(&mut c, gain);
        for change in c.changes.iter() {
            self.held.people[change.employee] = true;
        }
        self.accept(c);
        Some(())
    }

    /// Notes on `c` what the last score found, as an accepted change has it.
    fn price(&self, c: &mut Candidate, gain: f64) {
        c.rank = gain;
        c.by_product = Some(self.by_product.clone());
        c.game_gain = self.game_gain;
        let switch = c.retool.map(|_| SwitchGain {
            live: gain,
            game: self.game_gain,
            production_points: self.switch_production_points,
        });
        c.priced = Some(Priced { gain, exposure: self.exposure, need: 0.0, switch });
    }

    fn force_back(&self, random: &mut Mulberry32) -> Option<Candidate> {
        let mut list = self.homeward();
        let all: Vec<usize> = (0..list.len()).collect();
        let at = pick(random, &all)?;
        Some(list.swap_remove(at))
    }

    fn force_swap(&self, random: &mut Mulberry32) -> Option<Candidate> {
        let people: Vec<usize> = self.people.iter().copied().filter(|&e| self.movable(e)).collect();
        let (e, f) = (pick(random, &people)?, pick(random, &people)?);
        let (here, there) = (self.place_of(e), self.place_of(f));
        if here == there || !self.env.runs(here) && !self.env.runs(there) {
            return None;
        }
        let to = |e: usize, slot: usize| Change {
            employee: e,
            company: slot,
            tool: self.tool_at(self.assignment[e].tool, self.env.company_at[slot]),
        };
        Some(Candidate::new(
            Rc::new(vec![to(e, there), to(f, here)]),
            CandidateKey::Swap { a: e.min(f), b: e.max(f), tools: SwapTools::Keep },
        ))
    }

    fn force_switch(&mut self, random: &mut Mulberry32) -> Option<Candidate> {
        let on: Vec<usize> =
            self.env.planned.iter().copied().filter(|&s| self.env.runs(s)).collect();
        let slot = pick(random, &on)?;
        let now = self.env.plan.companies[self.env.company_at[slot]].record.product;
        let mut goods = self.switches.as_ref()?.products(now);
        goods.truncate(GOODS_TRIED);
        let product = pick(random, &goods)?;
        let home = self.env.home(slot);
        let company = if self.env.plan.companies[home].record.product == product {
            home
        } else {
            self.variant(slot, product)?
        };
        let key = CandidateKey::Product { company: slot, product, equip: false, follow_up: None };
        let mut c = Candidate::new(Rc::default(), key);
        c.retool = Some(Retool { slot, company });
        self.held.places[slot] = true;
        Some(c)
    }

    fn force_run(&mut self, random: &mut Mulberry32) -> Option<Candidate> {
        let (on, off): (Vec<usize>, Vec<usize>) =
            self.env.planned.iter().copied().partition(|&s| self.env.runs(s));
        let (closed, opened) = (pick(random, &on), pick(random, &off)?);
        let closed = if on.len() < self.env.running_most() { None } else { Some(closed?) };
        let openings = self.openings(opened);
        let opening = pick(random, &openings)?;
        let (_, c) = self.toggle(closed, Some(opening))?;
        let c = self.best_of(vec![(0.0, c)], /* forced */ true)?;
        for slot in closed.into_iter().chain([opened]) {
            self.held.places[slot] = true;
        }
        Some(c)
    }

    // --- Switches that pay at today's prices only ---

    /// What the switch at `slot` gains the plan as it stands: at today's
    /// prices and at the game's.
    fn switch_gain(&mut self, slot: usize) -> SwitchGain {
        let back = [Retool { slot, company: self.env.home(slot) }];
        let company = self.env.company_at[slot];
        let margin = self.env.plan.companies[company].record.margin;
        let staff = if margin == 0.0 { 0.0 } else { self.money[slot] / margin };
        let production_points = staff + self.env.base(company).production_points;
        match self.score_afresh(&[], &back, Some(slot), /* bound */ false) {
            Some(lost) => SwitchGain { live: -lost, game: -self.game_gain, production_points },
            None => SwitchGain { live: 0.0, game: 0.0, production_points },
        }
    }

    /// Takes back a switch the plan has and `before` hasn't, unless it pays
    /// at the worse of today's prices and the game's, as the search asks of
    /// any switch. Whether it took one back.
    fn take_back(&mut self, before: &Standing) -> bool {
        for CompanySwitch { slot, product } in self.switched.clone() {
            if before.switched.iter().any(|x| x.slot == slot && x.product == product) {
                continue;
            }
            let SwitchGain { live, game, .. } = self.switch_gain(slot);
            let on = Retool { slot, company: self.env.company_at[slot] };
            if live.min(game) > self.switch_need(on, &[]) {
                continue;
            }
            let home = self.env.home(slot);
            let product = self.env.plan.companies[home].record.product;
            let key =
                CandidateKey::Product { company: slot, product, equip: false, follow_up: None };
            let mut c = Candidate::new(Rc::default(), key);
            c.retool = Some(Retool { slot, company: home });
            self.price(&mut c, -live);
            self.accept(c);
            return true;
        }
        false
    }

    // --- The plan's own story ---

    /// Tells the plan by its steps, the one that gains most first, instead of
    /// by the changes that led to it, many of them forced or undone: what
    /// each gains, whose tools go with it, and what each switch does.
    pub fn tell(&mut self) {
        let mut steps: Vec<(StepShare, Step)> = Vec::new();
        for step in self.steps() {
            let share = match step {
                Step::Switch { slot, .. } => {
                    let gain = self.switch_gain(slot).live;
                    Some(StepShare { gain, by_product: Vec::new() })
                }
                _ => self.step_share(&step),
            };
            steps.push((share.unwrap_or(StepShare { gain: 0.0, by_product: Vec::new() }), step));
        }
        sort_list(&mut steps, &|a, b| b.0.gain.total_cmp(&a.0.gain));
        self.accepted.clear();
        let mut told = vec![false; self.env.plan.people.len()];
        for (at, (share, step)) in steps.into_iter().enumerate() {
            let need = if self.options.min_max { 0.0 } else { self.step_asks(&step) };
            let mut switch = None;
            let people = match step {
                Step::Move { people, .. } => people,
                Step::Swap { ring } => ring,
                Step::Switch { slot, to, .. } => {
                    self.switched_by[slot] = Some(at);
                    switch = Some(CompanySwitch { slot, product: to });
                    Vec::new()
                }
                Step::Run { off, on } => {
                    for slot in [off, on].into_iter().flatten() {
                        self.toggled_by[slot] = Some(at);
                    }
                    Vec::new()
                }
            };
            for &e in &people {
                self.moved_by[e] = Some(at);
                told[e] = true;
            }
            self.accepted.push(Accepted {
                key: None,
                changes: Rc::new(people.iter().map(|&e| self.change_of(e)).collect()),
                gain: share.gain,
                exposure: None,
                need,
                by_product: Rc::new(share.by_product),
                game: None,
                switch,
            });
        }
        // Who stays and gets or gives up a tool goes with whoever had it or
        // has it now.
        let mut left: Vec<usize> = (self.people.iter().copied())
            .filter(|&e| !told[e] && self.assignment[e].tool != self.env.plan.equipped[e])
            .collect();
        let mut at = 0;
        while at < self.accepted.len() || !left.is_empty() {
            if at == self.accepted.len() {
                let changes = Rc::new(vec![self.change_of(left.remove(0))]);
                let need = self.floor;
                self.accepted.push(Accepted {
                    key: None,
                    changes,
                    gain: 0.0,
                    exposure: None,
                    need,
                    by_product: Rc::default(),
                    game: None,
                    switch: None,
                });
            }
            let mut changes: Vec<Change> = self.accepted[at].changes.to_vec();
            while let Some(i) =
                left.iter().position(|&e| changes.iter().any(|x| self.pass_a_tool(e, x.employee)))
            {
                changes.push(self.change_of(left.remove(i)));
            }
            self.accepted[at].changes = Rc::new(changes);
            at += 1;
        }
        self.reports.clear();
        for CompanySwitch { slot, .. } in self.switched.clone() {
            let gain = self.switch_gain(slot);
            let retool = Retool { slot, company: self.env.company_at[slot] };
            let mut report = self.switch_report(retool, gain, None);
            let plan = &self.env.plan;
            report.spares = (self.roster[slot].iter())
                .filter_map(|&e| self.assignment[e].tool)
                .filter(|&t| !plan.equipped.contains(&Some(t)))
                .collect();
            report.spares.sort_unstable();
            self.reports.push(report);
        }
    }
    fn change_of(&self, e: usize) -> Change {
        Change { employee: e, company: self.place_of(e), tool: self.assignment[e].tool }
    }
    /// Whether one of the two has the tool the other holds today.
    fn pass_a_tool(&self, e: usize, f: usize) -> bool {
        let gets = |e: usize, f: usize| {
            let tool = self.assignment[e].tool;
            tool.is_some() && tool == self.env.plan.equipped[f]
        };
        gets(e, f) || gets(f, e)
    }

    // --- Going back ---

    fn standing(&self) -> Standing {
        Standing {
            assignment: self.assignment.clone(),
            holder: self.holder.clone(),
            roster: self.roster.clone(),
            company_at: self.env.company_at.clone(),
            takes_tool: self.takes_tool.clone(),
            moved_by: self.moved_by.clone(),
            switched_by: self.switched_by.clone(),
            toggled_by: self.toggled_by.clone(),
            switched: self.switched.clone(),
            reports: self.reports.clone(),
            accepted: self.accepted.len(),
            value: self.plan_value(),
            money: self.plan_money(),
            asked: self.plan_asks(),
        }
    }

    fn back_to(&mut self, before: Standing) {
        for slot in 0..self.roster.len() {
            // What was worked out for a place holds while its people, their
            // tools and its record stay the same.
            let same_tool = |&e: &usize| self.assignment[e].tool == before.assignment[e].tool;
            if self.roster[slot] != before.roster[slot]
                || self.env.company_at[slot] != before.company_at[slot]
                || !before.roster[slot].iter().all(same_tool)
            {
                self.composition[slot] += 1;
            }
        }
        self.assignment = before.assignment;
        self.holder = before.holder;
        self.roster = before.roster;
        self.env.company_at = before.company_at;
        self.takes_tool = before.takes_tool;
        self.moved_by = before.moved_by;
        self.switched_by = before.switched_by;
        self.toggled_by = before.toggled_by;
        self.switched = before.switched;
        self.reports = before.reports;
        self.accepted.truncate(before.accepted);
        self.refresh();
    }
}
