//! What one more toolbox is worth to a workforce, in money (`toolboxValue`).
//!
//! A toolbox only opens. It gives one tool, which works in every company:
//! its rarity and bonus from the loot table (`cfg::TOOL_RARITIES`). Since
//! v0.28.6 a tool dismantles for tool scraps, which can't be sold: they
//! only craft tools, of a chosen rarity, for the scraps a new tool
//! dismantles for (`base_scrap + bonus_scrap`) and some steel
//! (`craft_steel`), the bonus even over the rarity's range. So a toolbox is
//! worth only what its tool and its scraps do at the workforce's own seats.
//!
//! The long run, as the workforce stands. A seat holding a tool of a rarity
//! earns its bonus and wears `bonus_scrap` tool scraps over 500 worked
//! hours (`tool_hours`); a roll below the one worth keeping is dismantled
//! whole and crafted again, for the steel alone (`rolled`). A rarity up is
//! worth more and wears more, so at each seat the steps up from no tool
//! earn less per scrap one after another (`steps`, the upper hull). The
//! toolboxes the workforce finds (`found_per_hour`, the tool scraps their
//! tools dismantle for) pay for the steps, best gain per scrap first,
//! until they run out: a tool scrap is worth the gain per scrap of the
//! first step they can't pay for (0 if they pay for every one). A toolbox
//! is its tool's scraps at that price, and the steel its tool saves where
//! the seats hold its rarity, for the share of the rarity's finds the seats
//! wear out.
//!
//! The seats are the employees of the working companies, planned or not
//! (an unplanned company still finds toolboxes and wears its tools out),
//! and each empty seat one of its company's average employee. A point of bonus
//! adds `production / output_divisor / 100 x margin` an hour at a seat.
//! Left out: the tools held now and the stock of tool scraps (a seat takes
//! its rarity at once), a seat's working days (it is filled again), and
//! the scraps the game rounds down.

use crate::cfg::{CFG, TOOL_RARITIES, ToolRarity, tool_hours};
use crate::project::flag;
use crate::rules::{shown_luck, toolbox_rate};
use crate::snapshot::Snapshot;
use crate::sort::sort_list;

/// A rarity held at a seat, a day at a time.
#[derive(Clone, Copy)]
struct Step {
    /// Its index in `TOOL_RARITIES`; None for no tool.
    rarity: Option<usize>,
    /// The money it adds a day, net of the steel its crafts take.
    net: f64,
    /// The tool scraps it wears a day.
    scraps: f64,
}

/// A rarity at a seat where a point of bonus adds `point` money a day: the
/// roll worth keeping (a tool below it crafted again, for the steel alone),
/// with its money a day net of that steel, and its wear.
fn rolled(index: usize, rarity: &ToolRarity, point: f64, steel_price: f64) -> Step {
    let life = tool_hours() / 24.0;
    let (lo, hi) = (rarity.bonus_min, rarity.bonus_max);
    let n = (hi - lo + 1) as f64;
    let craft = rarity.craft_steel * steel_price;
    let mut best = f64::NEG_INFINITY;
    for keep in lo..=hi {
        let bonus = (keep + hi) as f64 / 2.0;
        let crafts = n / (hi - keep + 1) as f64;
        best = best.max(point * bonus - craft * crafts / life);
    }
    Step { rarity: Some(index), net: best, scraps: rarity.bonus_scrap / life }
}

/// The rarities worth a step up at a seat: the upper hull of (scraps, net)
/// from no tool, so the gain per scrap falls step by step.
fn steps(point: f64, steel_price: f64) -> Vec<Step> {
    let mut hull = vec![Step { rarity: None, net: 0.0, scraps: 0.0 }];
    for (index, rarity) in TOOL_RARITIES.iter().enumerate() {
        let o = rolled(index, rarity, point, steel_price);
        if o.net <= 0.0 {
            continue;
        }
        while hull.len() > 1 {
            let (a, b) = (hull[hull.len() - 2], hull[hull.len() - 1]);
            if (b.net - a.net) / (b.scraps - a.scraps) <= (o.net - b.net) / (o.scraps - b.scraps) {
                hull.pop();
            } else {
                break;
            }
        }
        if o.net > hull[hull.len() - 1].net {
            hull.push(o);
        }
    }
    hull
}

/// The tool scraps a toolbox's tool dismantles for, new, on average.
fn box_scraps() -> f64 {
    TOOL_RARITIES.iter().map(|r| r.share / 100.0 * (r.base_scrap + r.bonus_scrap)).sum()
}

/// What a point of tool bonus adds a day at each seat, in money: the
/// employees of the working companies that make a good, planned or not,
/// then each empty seat at its company's average.
fn seat_points(s: &Snapshot) -> Vec<f64> {
    let mut points = Vec::new();
    for (ci, c) in s.companies.iter().enumerate() {
        if c.record.disabled || c.record.tool_type == 0 {
            continue;
        }
        let mut members = Vec::new();
        for e in &s.employees {
            if s.first_company(e.record.company) != Some(ci) {
                continue;
            }
            // Production as the game reports it, after traits and coworkers.
            let production = e
                .observed
                .and_then(|o| o.production)
                .unwrap_or(e.record.production + e.record.trait_production);
            let point = production / CFG.output_divisor / 100.0 * c.record.margin * 24.0;
            members.push(point.max(0.0));
        }
        if members.is_empty() {
            continue;
        }
        let mean = members.iter().sum::<f64>() / members.len() as f64;
        let empty = (c.capacity - members.len() as f64).max(0.0) as usize;
        points.extend(members);
        points.extend(std::iter::repeat_n(mean, empty));
    }
    points
}

/// The long run's tools: a tool scrap's price, and each seat's rarity.
struct Tools {
    price: f64,
    held: Vec<Option<usize>>,
}

/// The finds (`supply`, tool scraps a day) pay for the seats' steps up,
/// best gain per scrap first; a tool scrap is worth the gain per scrap of
/// the first one they can't.
fn tools(points: &[f64], supply: f64, steel_price: f64) -> Tools {
    let hulls: Vec<Vec<Step>> = points.iter().map(|&p| steps(p, steel_price)).collect();
    // (seat, step, scraps, gain per scrap)
    let mut queue: Vec<(usize, usize, f64, f64)> = Vec::new();
    for (seat, hull) in hulls.iter().enumerate() {
        for i in 1..hull.len() {
            let (a, b) = (hull[i - 1], hull[i]);
            queue.push((seat, i, b.scraps - a.scraps, (b.net - a.net) / (b.scraps - a.scraps)));
        }
    }
    sort_list(&mut queue, &|a, b| b.3.total_cmp(&a.3));
    let mut at = vec![0usize; points.len()];
    let (mut left, mut price) = (supply, 0.0);
    for &(seat, i, scraps, rate) in &queue {
        if i != at[seat] + 1 {
            continue;
        }
        if scraps > left {
            price = rate;
            break;
        }
        left -= scraps;
        at[seat] = i;
    }
    Tools { price, held: hulls.iter().zip(&at).map(|(hull, &i)| hull[i].rarity).collect() }
}

/// What one more toolbox is worth to the snapshot's workforce, in money.
pub fn value(s: &Snapshot) -> f64 {
    let steel_price = s.steel_price;
    let boxes = found_per_hour(s) * 24.0;
    let t = tools(&seat_points(s), boxes * box_scraps(), steel_price);
    let mut total = 0.0;
    for (index, rarity) in TOOL_RARITIES.iter().enumerate() {
        let scraps = t.price * (rarity.base_scrap + rarity.bonus_scrap);
        // A found tool of a rarity the seats hold stands in for a craft,
        // for as many of the rarity as the seats wear out.
        let worn =
            t.held.iter().filter(|&&r| r == Some(index)).count() as f64 * 24.0 / tool_hours();
        let found = boxes * rarity.share / 100.0;
        let used = if found > 0.0 { (worn / found).min(1.0) } else { 0.0 };
        total += rarity.share / 100.0 * (scraps + used * rarity.craft_steel * steel_price);
    }
    total
}

/// Toolboxes the workforce finds an hour, as the projection counts them
/// now (`project::instant`): Luck's chance, doubled by Scavenger, none with
/// the storage full unless they are a Salvager, none in a disabled company.
/// Luck is the game's reported figure when it gives one; otherwise their
/// own with their coworkers' Lucky Charm and Jinx (their own traits' Luck
/// left out), at least 1.
fn found_per_hour(s: &Snapshot) -> f64 {
    let mut found = 0.0;
    for e in &s.employees {
        let r = &e.record;
        let Some(c) = s.first_company(r.company) else { continue };
        let company = &s.companies[c].record;
        if company.disabled || (company.full && r.flags & flag::SALVAGER == 0) {
            continue;
        }
        let luck = match r.observed_luck.or(r.training_luck) {
            Some(observed) => {
                shown_luck(observed + r.luck - r.training_base_luck.unwrap_or(r.luck))
            }
            None => {
                let mut luck = r.luck;
                for o in &s.employees {
                    if o.record.company == r.company && o.record.id != r.id {
                        luck += if o.record.flags & flag::LUCKY_CHARM != 0 { 3.0 } else { 0.0 };
                        luck -= if o.record.flags & flag::JINX != 0 { 2.0 } else { 0.0 };
                    }
                }
                shown_luck(luck)
            }
        };
        found += toolbox_rate(luck) * if r.flags & flag::SCAVENGER != 0 { 2.0 } else { 1.0 };
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::{CompanyRecord, EmployeeRecord, intern};
    use crate::snapshot::{Company, Employee};

    const STEEL: f64 = 2.0;
    /// Tool scraps a toolbox's tool dismantles for, new, on average.
    const SCRAPS: f64 = 39.324;

    fn close(a: f64, b: f64) {
        assert!((a - b).abs() <= 1e-9 * b.abs().max(1.0), "{a} is not {b}");
    }

    fn company(id: &str, product: &str, margin: f64, capacity: f64) -> Company {
        let tool_type = crate::pricing::tool_type_of(product).map_or(0, intern);
        let record = CompanyRecord {
            id: intern(id),
            product: intern(product),
            tool_type,
            margin,
            capacity,
            ..Default::default()
        };
        Company { record, capacity, ..Default::default() }
    }

    /// An employee with 1,000 days to work.
    fn employee(id: &str, company: &str, production: f64, luck: f64) -> Employee {
        let record = EmployeeRecord {
            id: intern(id),
            company: intern(company),
            production,
            luck,
            retire_in_days: Some(1000.0),
            ..Default::default()
        };
        Employee { record, ..Default::default() }
    }

    /// Steel at `STEEL`.
    fn snapshot(companies: Vec<Company>, employees: Vec<Employee>) -> Snapshot {
        Snapshot { days: 1000.0, steel_price: STEEL, companies, employees, ..Default::default() }
    }

    /// A grain company of one seat where a point of tool bonus adds 1.2
    /// money a day, its employee with `luck` Luck.
    fn farm(luck: f64) -> Snapshot {
        snapshot(vec![company("c", "grain", 0.5, 1.0)], vec![employee("e", "c", 40.0, luck)])
    }
    const POINT: f64 = 1.2;

    #[test]
    fn the_tables_give_the_measured_averages() {
        assert_eq!(tool_hours(), 500.0);
        close(TOOL_RARITIES.iter().map(|r| r.share).sum(), 100.0);
        close(box_scraps(), SCRAPS);
        // A craft costs what a new tool dismantles for: 3 x base.
        for r in &TOOL_RARITIES {
            close(r.base_scrap + r.bonus_scrap, 3.0 * r.base_scrap);
        }
    }

    #[test]
    fn a_workforce_that_can_use_no_tool_gets_nothing() {
        // Tool scraps don't sell, so with no seat a toolbox is worth nothing.
        close(value(&snapshot(Vec::new(), Vec::new())), 0.0);
        // A company that is disabled and one that loses money on every point.
        let mut disabled = company("c", "iron", 0.5, 1.0);
        disabled.record.disabled = true;
        let companies = vec![disabled, company("d", "steel", -0.1, 1.0)];
        let employees = ["c", "d"].map(|c| employee(c, c, 40.0, 2.0)).to_vec();
        close(value(&snapshot(companies, employees)), 0.0);
        // One that isn't planned still works, so its seats count.
        let mut unplanned = farm(2.0);
        unplanned.companies[0].excluded = true;
        close(value(&unplanned), value(&farm(2.0)));
        assert!(value(&unplanned) > 0.0);
    }

    #[test]
    fn a_rarity_keeps_the_roll_worth_its_steel() {
        // Without a steel price every craft is free: keep only the best roll.
        let rare = &TOOL_RARITIES[2];
        close(rolled(2, rare, POINT, 0.0).net, POINT * 20.0);
        // Its wear: 36 tool scraps over 500 hours.
        close(rolled(2, rare, POINT, 0.0).scraps, 36.0 * 24.0 / 500.0);
        // With steel, keeping every roll costs one craft a tool.
        let any = POINT * 16.5 - 4.0 * STEEL * 24.0 / 500.0;
        assert!(rolled(2, rare, POINT, STEEL).net >= any);
        assert!(rolled(2, rare, POINT, STEEL).net < POINT * 20.0);
    }

    #[test]
    fn each_step_up_earns_less_per_scrap() {
        for point in [0.01, 0.1, 1.2, 10.0] {
            let hull = steps(point, STEEL);
            assert!(hull[0].rarity.is_none());
            let mut last = f64::INFINITY;
            for w in hull.windows(2) {
                assert!(w[1].net > w[0].net && w[1].scraps > w[0].scraps);
                let rate = (w[1].net - w[0].net) / (w[1].scraps - w[0].scraps);
                assert!(rate < last, "point {point}");
                last = rate;
            }
        }
        // A seat that earns nothing from a tool takes none.
        assert_eq!(steps(0.0, STEEL).len(), 1);
    }

    #[test]
    fn a_tool_scrap_is_worth_the_first_step_the_finds_cant_pay_for() {
        let hull = steps(POINT, STEEL);
        let first = (hull[1].net - hull[0].net) / hull[1].scraps;
        // No finds: the first step's gain per scrap, and nothing held.
        let none = tools(&[POINT, POINT], 0.0, STEEL);
        close(none.price, first);
        assert_eq!(none.held, vec![None, None]);
        // Enough for one seat's first step: the other seat's is next.
        let one = tools(&[POINT, POINT], hull[1].scraps, STEEL);
        close(one.price, first);
        assert_eq!(one.held.iter().filter(|r| r.is_some()).count(), 1);
        // Enough for every step: the scraps are worth nothing more.
        let top = hull[hull.len() - 1];
        let all = tools(&[POINT, POINT], 2.0 * top.scraps + 1e-9, STEEL);
        close(all.price, 0.0);
        assert_eq!(all.held, vec![top.rarity, top.rarity]);
        // A seat that earns more takes its steps first.
        let pair = tools(&[POINT, 10.0 * POINT], hull[1].scraps, STEEL);
        assert!(pair.held[0].is_none() && pair.held[1].is_some());
    }

    #[test]
    fn more_luck_makes_each_toolbox_worth_less() {
        let mut last = f64::INFINITY;
        for luck in [1.0, 5.0, 20.0, 100.0, 1e4, 1e8] {
            let v = value(&farm(luck));
            assert!(v <= last + 1e-12 && v >= 0.0, "Luck {luck}: {v}");
            last = v;
        }
        // Past every step the scraps are worth nothing, and the steel a
        // found tool saves is spread over ever more finds.
        assert!(last < 1e-3);
        // Little Luck: the scraps at the next step's gain per scrap.
        let low = value(&farm(1.0));
        assert!(low > SCRAPS * 0.01);
    }

    #[test]
    fn a_found_tool_saves_a_craft_where_the_seats_hold_its_rarity() {
        // Finds past every step: the scraps are worth nothing, but a tool of
        // the rarity held stands in for a craft while the seats wear more
        // of it out than are found.
        let s = farm(200.0);
        let points = seat_points(&s);
        let boxes = found_per_hour(&s) * 24.0;
        let t = tools(&points, boxes * SCRAPS, STEEL);
        close(t.price, 0.0);
        let held = t.held[0].expect("a rarity held");
        let r = &TOOL_RARITIES[held];
        let worn = 24.0 / 500.0;
        let found = boxes * r.share / 100.0;
        close(value(&s), r.share / 100.0 * (worn / found).min(1.0) * r.craft_steel * STEEL);
    }

    #[test]
    fn an_empty_seat_counts_as_its_companys_average_employee() {
        let s = snapshot(
            vec![company("c", "grain", 0.5, 4.0)],
            vec![employee("a", "c", 40.0, 1.0), employee("b", "c", 20.0, 1.0)],
        );
        let points = seat_points(&s);
        assert_eq!(points.len(), 4);
        close(points[0], POINT);
        close(points[1], POINT / 2.0);
        close(points[2], 0.75 * POINT);
        close(points[3], 0.75 * POINT);
        // A company with nobody in it adds no seats.
        let empty = snapshot(vec![company("c", "grain", 0.5, 4.0)], Vec::new());
        assert!(seat_points(&empty).is_empty());
    }

    // The reported Luck moves with their own, never under 1: Luck 3 beside a
    // Jinx (reported 1) still finds toolboxes at Luck 1 after losing 2.
    #[test]
    fn toolboxes_found_at_the_reported_luck_stop_at_1() {
        let mut s = farm(1.0);
        s.employees[0].record.training_base_luck = Some(3.0);
        s.employees[0].record.observed_luck = Some(1.0);
        close(found_per_hour(&s), 0.001);
    }

    #[test]
    fn toolboxes_found_follow_the_projection() {
        // Luck 27 with Scavenger: 5.4 % an hour, no cap.
        let mut s = farm(27.0);
        s.employees[0].record.flags = flag::SCAVENGER;
        close(found_per_hour(&s), 0.054);
        // The game's reported Luck stands in, a Lucky Charm coworker's 3
        // included.
        s.employees[0].record.observed_luck = Some(30.0);
        close(found_per_hour(&s), 0.06);
        s.employees[0].record.observed_luck = None;
        let mut charm = employee("f", "c", 10.0, 0.0);
        charm.record.flags = flag::LUCKY_CHARM;
        s.employees.push(charm);
        close(found_per_hour(&s), 0.06 + 0.001);
        // Storage full: only a Salvager finds any. Disabled: nobody.
        s.companies[0].record.full = true;
        close(found_per_hour(&s), 0.0);
        s.employees[0].record.flags |= flag::SALVAGER;
        close(found_per_hour(&s), 0.06);
        s.companies[0].record.disabled = true;
        close(found_per_hour(&s), 0.0);
    }
}
