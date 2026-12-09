//! What one more toolbox is worth to a workforce, in money (`toolboxValue`).
//!
//! A toolbox only opens. It gives one tool, which works in every company:
//! its rarity and bonus from the loot table (`cfg::TOOL_RARITIES`). A tool
//! can't be sold, but it can be dismantled for scraps at any time, so it is
//! worth the larger of
//! - dismantling it now: `p x (base + bonus scrap)`, with `p` the scrap
//!   price;
//! - using it, then dismantling what is left: over `H` worked hours it adds
//!   its bonus to the holder's output, and `H / 500` of its bonus scrap goes.
//!
//! So an hour of use is worth `bonus x point - p x bonus scrap / 500`, where
//! `point` is what one point of bonus adds to the holder's output, in money
//! an hour (a tool's bonus adds to the holder's other bonuses). A tool is
//! used only where that is above 0: a legendary or mythic tool can be worth
//! more as scrap than at work for a weak employee. With no planned company
//! working, a tool is worth its scrap.
//!
//! Who would use it is read off the snapshot (`seats`): the employees of
//! the planned companies, with the tool each works with now, spare tools
//! counted on those without one. Whether the tool gets its hours depends on
//! how many toolboxes the workforce finds (`found_per_hour`) against the
//! tools its seats wear out, one per seat every 500 worked hours:
//! - while fewer are found than wear out, every tool is worked to the end
//!   somewhere, so it is worth its hours at the best seat it can have: at
//!   once where it beats the tool held (or none is), else once the better
//!   tool there has worn out;
//! - of the tools found beyond that, each can only take the place of a
//!   worse one, which is dismantled with the durability it has left. It is
//!   worth the difference between the two, hour by hour, at the best such
//!   seat, and its scrap where it beats none.
//!
//! A seat without a tool now stays empty only until the finds fill every
//! seat (`fill_hours`), so a tool found beyond the wear-out works there in
//! full until then, and after it takes the place of the tool the seat would
//! hold by then: its gain is averaged over the toolbox tools a seat may
//! hold, each by its share of toolboxes.
//!
//! A toolbox is counted as the first kind for the share the wear-out makes
//! room for (`worn out / found`, at most 1) and as the second for the rest.
//! That is the average over the tools found, so the value falls smoothly as
//! Luck rises past the wear-out, where the very last tool's would drop at
//! once.
//!
//! An estimate, not a simulation of the tool pool. It takes each tool to
//! its best seat as if it were the only one found, keeps a tool at one seat
//! (one whose holder retires is dismantled, not handed on), reads seats and
//! the tools held as they are now (an empty seat fills as above), and
//! doesn't round scraps down as the game does.
//! Hours are worked hours, for the bonus and the wear alike: like the
//! projection, it takes a planned company to bank every hour (see
//! `Config::tool_durability` for an hour with the storage full).

use crate::cfg::{CFG, TOOL_RARITIES, ToolRarity, tool_hours};
use crate::pricing::TOOL_TYPES;
use crate::project::{flag, intern, working_days};
use crate::rules::toolbox_rate;
use crate::snapshot::Snapshot;
use crate::sort::sort_list;

/// The tool a seat works with now.
#[derive(Clone, Copy)]
struct Held {
    /// Its bonus, %.
    bonus: f64,
    /// The worked hours it has left.
    hours: f64,
    /// The scrap an hour of work takes off it, in money.
    wear: f64,
}

/// An employee who can work with a tool of one type.
struct Seat {
    /// What one point of tool bonus adds to their output, in money an hour.
    point: f64,
    /// The hours they work inside the horizon.
    hours: f64,
    held: Option<Held>,
}

/// What one more toolbox is worth to the snapshot's workforce, in money.
pub fn value(s: &Snapshot) -> f64 {
    let price = s.scrap_price;
    let horizon = s.hours.unwrap_or(s.days * 24.0);
    let horizon = if horizon.is_finite() { horizon.max(0.0) } else { 0.0 };
    let types = TOOL_TYPES.len() as f64;
    let found = found_per_hour(s) / types;
    let mut total = 0.0;
    for tool_type in TOOL_TYPES {
        total += type_value(&seats(s, intern(tool_type), horizon, price), found, price);
    }
    total / types
}

/// The mean of `of(rarity, bonus)` over the tools a toolbox holds.
fn mean_tool(mut of: impl FnMut(&ToolRarity, f64) -> f64) -> f64 {
    let mut mean = 0.0;
    for rarity in &TOOL_RARITIES {
        let mut sum = 0.0;
        for bonus in rarity.bonus_min..=rarity.bonus_max {
            sum += of(rarity, bonus as f64);
        }
        mean += rarity.share / 100.0 * sum / (rarity.bonus_max - rarity.bonus_min + 1) as f64;
    }
    mean
}

/// The scrap an hour of work takes off a tool of this rarity, in money.
fn wear(rarity: &ToolRarity, price: f64) -> f64 {
    price * rarity.bonus_scrap / tool_hours()
}

/// The rarity a tool's bonus says it is.
fn rarity_of(bonus: f64) -> &'static ToolRarity {
    let last = &TOOL_RARITIES[TOOL_RARITIES.len() - 1];
    TOOL_RARITIES.iter().find(|r| bonus <= r.bonus_max as f64).unwrap_or(last)
}

/// A toolbox whose tool is of one type: the seats that take it, and how
/// many tools of the type the workforce finds an hour.
fn type_value(seats: &[Seat], found: f64, price: f64) -> f64 {
    let life = tool_hours();
    let worn = seats.len() as f64 / life;
    let room = if found > worn { worn / found } else { 1.0 };
    let fill = if found > worn { fill_hours(seats, found) } else { f64::INFINITY };
    // The tools a toolbox holds: bonus, wear an hour, and share of toolboxes.
    let mut loot: Vec<(f64, f64, f64)> = Vec::new();
    for rarity in &TOOL_RARITIES {
        let count = (rarity.bonus_max - rarity.bonus_min + 1) as f64;
        for bonus in rarity.bonus_min..=rarity.bonus_max {
            loot.push((bonus as f64, wear(rarity, price), rarity.share / 100.0 / count));
        }
    }
    mean_tool(|rarity, bonus| {
        let wear = wear(rarity, price);
        // Above its scrap: worked to the end, and in place of a worse tool.
        let (mut worked, mut replacing) = (0.0_f64, 0.0_f64);
        for seat in seats {
            let hour = bonus * seat.point - wear;
            let hours = seat.hours.min(life);
            match seat.held {
                None => {
                    worked = worked.max(hours * hour);
                    // Empty until the seats fill, then holding a toolbox
                    // tool: the gain over it is averaged over the toolbox
                    // tools the seat may hold, by their share of toolboxes.
                    let empty = hours.min(fill);
                    let mut over_held = 0.0;
                    if hours > empty {
                        for &(held, held_wear, share) in &loot {
                            if held < bonus {
                                let held_hour = (held * seat.point - held_wear).max(0.0);
                                over_held += share * (hour - held_hour).max(0.0);
                            }
                        }
                    }
                    replacing = replacing.max(empty * hour + (hours - empty) * over_held);
                }
                Some(held) if held.bonus < bonus => {
                    worked = worked.max(hours * hour);
                    // A held tool not worth its wear there loses nothing.
                    let held_hour = (held.bonus * seat.point - held.wear).max(0.0);
                    replacing = replacing.max(hours * (hour - held_hour));
                }
                Some(held) => {
                    worked = worked.max((seat.hours - held.hours).clamp(0.0, life) * hour);
                }
            }
        }
        price * (rarity.base_scrap + rarity.bonus_scrap) + room * worked + (1.0 - room) * replacing
    })
}

/// The worked hours until the tools found fill every seat, when more are
/// found than wear out. A held tool wears out after `life` hours, so with
/// `n` seats holding one, `n` grows by `found - n / life` an hour toward
/// `life x found`, above the seats: it reaches them after
/// `life x ln((life x found - held now) / (life x found - seats))`.
fn fill_hours(seats: &[Seat], found: f64) -> f64 {
    let life = tool_hours();
    let held = seats.iter().filter(|s| s.held.is_some()).count() as f64;
    let steady = life * found;
    life * ((steady - held) / (steady - seats.len() as f64)).ln()
}

/// The employees who can work with a tool of `tool_type`, in snapshot
/// order: those of the planned, working companies whose good takes it,
/// where a tool adds to what they earn. Each with the tool they work with:
/// their own, or a spare. The best spares go to the seats without a tool
/// that would earn most with one; a tool is spare when nobody holds it, or
/// its holder is in a planned company and can't work with it.
fn seats(s: &Snapshot, tool_type: u32, horizon: f64, price: f64) -> Vec<Seat> {
    let mut seats: Vec<Seat> = Vec::new();
    let mut seat_of: Vec<Option<usize>> = vec![None; s.employees.len()];
    for (i, e) in s.employees.iter().enumerate() {
        let Some(c) = s.first_company(e.record.company) else { continue };
        let c = &s.companies[c];
        if c.excluded || c.record.disabled || c.record.tool_type != tool_type {
            continue;
        }
        // Production as the game reports it, after traits and coworkers.
        let production = e
            .observed
            .and_then(|o| o.production)
            .unwrap_or(e.record.production + e.record.trait_production);
        let point = production / CFG.output_divisor / 100.0 * c.record.margin;
        let hours = (working_days(&e.record) * 24.0).min(horizon);
        if point > 0.0 && hours > 0.0 {
            seat_of[i] = Some(seats.len());
            seats.push(Seat { point, hours, held: None });
        }
    }
    let mut spares: Vec<Held> = Vec::new();
    for t in &s.tools {
        // Hours are NaN when the snapshot doesn't give them.
        if t.tool.tool_type != tool_type || t.tool.hours.is_nan() || t.tool.hours <= 0.0 {
            continue;
        }
        let held = Held {
            bonus: t.tool.bonus,
            hours: t.tool.hours,
            wear: wear(rarity_of(t.tool.bonus), price),
        };
        if t.holder == 0 {
            spares.push(held);
            continue;
        }
        // A holder the snapshot doesn't have: not a tool to hand out.
        let Some(holder) = s.last_employee(t.holder) else { continue };
        match seat_of[holder] {
            Some(seat) => {
                if seats[seat].held.is_none_or(|h| h.bonus < held.bonus) {
                    seats[seat].held = Some(held);
                }
            }
            // Someone in a planned company who can't work with it hands it on.
            None if planned(s, holder) => spares.push(held),
            // A company that isn't planned keeps its tools.
            None => {}
        }
    }
    if !spares.is_empty() {
        sort_list(&mut spares, &|a, b| b.bonus.total_cmp(&a.bonus));
        let mut free: Vec<usize> = (0..seats.len()).filter(|&i| seats[i].held.is_none()).collect();
        sort_list(&mut free, &|&a, &b| earning(&seats[b]).total_cmp(&earning(&seats[a])));
        for (seat, spare) in free.into_iter().zip(spares) {
            seats[seat].held = Some(spare);
        }
    }
    seats
}

/// What a point of bonus earns at a seat over its hours with one tool.
fn earning(seat: &Seat) -> f64 {
    seat.point * seat.hours.min(tool_hours())
}

/// Whether employee `i`'s company is one the planner plans.
fn planned(s: &Snapshot, i: usize) -> bool {
    s.first_company(s.employees[i].record.company).is_some_and(|c| !s.companies[c].excluded)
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
        let luck = match r.observed_luck {
            Some(observed) => observed + r.luck - r.training_base_luck.unwrap_or(r.luck),
            None => {
                let mut luck = r.luck;
                for o in &s.employees {
                    if o.record.company == r.company && o.record.id != r.id {
                        luck += if o.record.flags & flag::LUCKY_CHARM != 0 { 3.0 } else { 0.0 };
                        luck -= if o.record.flags & flag::JINX != 0 { 2.0 } else { 0.0 };
                    }
                }
                luck.max(1.0)
            }
        };
        found += toolbox_rate(luck) * if r.flags & flag::SCAVENGER != 0 { 2.0 } else { 1.0 };
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::{self, CompanyRecord, EmployeeRecord};
    use crate::snapshot::{Company, Employee, Tool};

    const PRICE: f64 = 0.25;
    /// Scraps from opening a toolbox and dismantling its tool, on average.
    const SCRAPS: f64 = 39.324;
    /// The mean bonus of a toolbox's tool, %.
    const BONUS: f64 = 10.6525;

    fn close(a: f64, b: f64) {
        assert!((a - b).abs() <= 1e-9 * b.abs().max(1.0), "{a} is not {b}");
    }

    fn company(id: &str, product: &str, margin: f64) -> Company {
        let tool_type = crate::pricing::tool_type_of(product).map_or(0, intern);
        let record = CompanyRecord {
            id: intern(id),
            product: intern(product),
            tool_type,
            margin,
            ..Default::default()
        };
        Company { record, ..Default::default() }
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

    fn tool(holder: Option<&str>, tool_type: &str, bonus: f64, hours: f64) -> Tool {
        Tool {
            id: intern("tool"),
            tool: project::Tool {
                tool_type: intern(
                    crate::pricing::tool_type_of_code(tool_type).unwrap_or(tool_type),
                ),
                bonus,
                hours,
            },
            holder: holder.map_or(0, intern),
        }
    }

    /// A snapshot planned over 1,000 days, scraps at `PRICE`.
    fn snapshot(companies: Vec<Company>, employees: Vec<Employee>, tools: Vec<Tool>) -> Snapshot {
        Snapshot {
            days: 1000.0,
            scrap_price: PRICE,
            companies,
            employees,
            tools,
            ..Default::default()
        }
    }

    /// A grain company where a point of tool bonus adds 0.05 money
    /// an hour to its one employee's output, who has `luck` Luck.
    fn farm(luck: f64, tools: Vec<Tool>) -> Snapshot {
        snapshot(vec![company("c", "grain", 0.5)], vec![employee("e", "c", 40.0, luck)], tools)
    }
    const POINT: f64 = 0.05;

    #[test]
    fn the_tables_give_the_measured_averages() {
        assert_eq!(tool_hours(), 500.0);
        close(TOOL_RARITIES.iter().map(|r| r.share).sum(), 100.0);
        close(mean_tool(|r, _| r.base_scrap + r.bonus_scrap), SCRAPS);
        close(mean_tool(|_, bonus| bonus), BONUS);
        assert_eq!(rarity_of(6.0).bonus_scrap, 4.0);
        assert_eq!(rarity_of(7.0).bonus_scrap, 12.0);
        assert_eq!(rarity_of(80.0).bonus_scrap, 972.0);
    }

    #[test]
    fn a_workforce_that_can_use_no_tool_gets_the_scrap() {
        let scrap = PRICE * SCRAPS;
        close(value(&snapshot(Vec::new(), Vec::new(), Vec::new())), scrap);
        // A company that isn't planned, one that is disabled and one that
        // loses money on every point.
        let mut unplanned = company("b", "grain", 0.5);
        unplanned.excluded = true;
        let mut disabled = company("c", "iron", 0.5);
        disabled.record.disabled = true;
        let companies = vec![unplanned, disabled, company("d", "steel", -0.1)];
        let employees = ["b", "c", "d"].map(|c| employee(c, c, 40.0, 2.0)).to_vec();
        close(value(&snapshot(companies, employees, Vec::new())), scrap);
    }

    #[test]
    fn a_tool_less_workforce_with_low_luck_gets_a_full_tools_use() {
        // Every tool earns more at work than its wear: 500 hours of its
        // bonus, and its base scrap at the end.
        let base = PRICE * mean_tool(|r, _| r.base_scrap);
        close(value(&farm(2.0, Vec::new())), base + 500.0 * BONUS * POINT);
        // Retiring after 10 days: 240 hours, and the scrap left then.
        let mut retiring = farm(2.0, Vec::new());
        retiring.employees[0].record.retire_in_days = Some(10.0);
        let left = PRICE * mean_tool(|r, _| r.base_scrap + r.bonus_scrap * (1.0 - 240.0 / 500.0));
        close(value(&retiring), left + 240.0 * BONUS * POINT);
        // A horizon of 5 days ends it sooner still.
        retiring.days = 5.0;
        let left = PRICE * mean_tool(|r, _| r.base_scrap + r.bonus_scrap * (1.0 - 120.0 / 500.0));
        close(value(&retiring), left + 120.0 * BONUS * POINT);
    }

    #[test]
    fn each_tool_is_used_or_scrapped_whichever_is_more() {
        // A point of bonus adds 0.005 an hour: a mythic tool's wear (0.486
        // an hour) is more than its 65 % earns, a common one's is not.
        let weak = snapshot(
            vec![company("c", "grain", 0.5)],
            vec![employee("e", "c", 4.0, 2.0)],
            Vec::new(),
        );
        let point = 0.005;
        let used = mean_tool(|r, bonus| PRICE * r.base_scrap + 500.0 * bonus * point);
        let scrapped = PRICE * SCRAPS;
        let larger = mean_tool(|r, bonus| {
            (PRICE * r.base_scrap + 500.0 * bonus * point)
                .max(PRICE * (r.base_scrap + r.bonus_scrap))
        });
        assert!(larger > used && larger > scrapped);
        close(value(&weak), larger);
    }

    #[test]
    fn luck_far_past_the_wear_out_leaves_the_upgrade_or_the_scrap() {
        // The employee holds an uncommon sickle, +10 % with 400 hours left.
        let held = || vec![tool(Some("e"), "sickle", 10.0, 400.0)];
        let base = PRICE * mean_tool(|r, _| r.base_scrap);
        let full = base + 500.0 * BONUS * POINT;
        // Up to the wear-out (one tool every 500 hours: Luck 2) every tool
        // is worked.
        close(value(&farm(1.0, held())), full);
        close(value(&farm(2.0, held())), full);
        // Past it the value falls, toward what a better tool adds over the
        // held one, less the scrap it wears off beyond the held one's.
        let uncommon = wear(rarity_of(10.0), PRICE);
        let upgrade = mean_tool(|r, bonus| {
            let over = 500.0 * ((bonus - 10.0) * POINT - (wear(r, PRICE) - uncommon));
            PRICE * (r.base_scrap + r.bonus_scrap) + if bonus > 10.0 { over.max(0.0) } else { 0.0 }
        });
        assert!(upgrade > PRICE * SCRAPS && upgrade < full);
        let mut last = full;
        for luck in [3.0, 4.0, 100.0, 1e4, 1e9] {
            let v = value(&farm(luck, held()));
            assert!(v < last && v > upgrade, "Luck {luck}: {v}");
            last = v;
        }
        assert!((last - upgrade).abs() < 1e-5);
        // Luck 4 finds twice what wears out: half and half.
        close(value(&farm(4.0, held())), (full + upgrade) / 2.0);
        // No tool beats a +65 %: the scrap is what is left.
        let best = || vec![tool(Some("e"), "sickle", 65.0, 400.0)];
        close(value(&farm(2.0, best())), full);
        let v = value(&farm(1e9, best()));
        assert!(v >= PRICE * SCRAPS && v - PRICE * SCRAPS < 1e-5);
    }

    #[test]
    fn an_empty_seat_fills_then_a_tool_found_replaces_a_toolbox_tool() {
        // No tool held. Luck 4 finds two tools for every one that wears out:
        // the seat is empty for 500 x ln 2 hours, then holds a toolbox tool,
        // averaged over the toolbox tools it may hold.
        let full = PRICE * mean_tool(|r, _| r.base_scrap) + 500.0 * BONUS * POINT;
        let hour = |r: &ToolRarity, bonus: f64| bonus * POINT - wear(r, PRICE);
        let over_held =
            |r: &ToolRarity, bonus: f64| {
                let found = hour(r, bonus);
                mean_tool(|h, held| {
                    if held < bonus { (found - hour(h, held).max(0.0)).max(0.0) } else { 0.0 }
                })
            };
        let fill = 500.0 * 2.0_f64.ln();
        let scrap = |r: &ToolRarity| PRICE * (r.base_scrap + r.bonus_scrap);
        let luck4 = mean_tool(|r, bonus| {
            let replacing = fill * hour(r, bonus) + (500.0 - fill) * over_held(r, bonus);
            scrap(r) + 0.5 * 500.0 * hour(r, bonus) + 0.5 * replacing
        });
        close(value(&farm(4.0, Vec::new())), luck4);
        // More Luck fills the seat sooner: the value falls toward replacing
        // a toolbox tool, from the full use up to the wear-out.
        close(value(&farm(2.0, Vec::new())), full);
        // Luck 3 leaves it empty for 500 x ln 3 hours, longer than a tool
        // lasts.
        close(value(&farm(3.0, Vec::new())), full);
        let steady = mean_tool(|r, bonus| scrap(r) + 500.0 * over_held(r, bonus));
        assert!(steady > PRICE * SCRAPS && steady < luck4);
        let mut last = full;
        for luck in [4.0, 10.0, 100.0, 1e4, 1e9] {
            let v = value(&farm(luck, Vec::new()));
            assert!(v < last && v >= steady - 1e-9, "Luck {luck}: {v}");
            last = v;
        }
        assert!((last - steady).abs() < 1e-5);
    }

    #[test]
    fn spare_tools_count_at_the_seats_without_one() {
        // A spare +65 % of any code covers the seat; one that is used up
        // doesn't, nor one held in a company that isn't planned.
        for code in ["sickle", "hammer", "caliper6"] {
            let covered = value(&farm(1e9, vec![tool(None, code, 65.0, 500.0)]));
            assert!(covered - PRICE * SCRAPS < 1e-5, "{code}");
        }
        let open = value(&farm(1e9, Vec::new()));
        close(value(&farm(1e9, vec![tool(None, "sickle", 65.0, 0.0)])), open);
        let mut elsewhere = farm(1e9, vec![tool(Some("x"), "sickle", 65.0, 500.0)]);
        elsewhere.companies.push(Company { excluded: true, ..company("u", "grain", 0.5) });
        elsewhere.employees.push(employee("x", "u", 40.0, 0.0));
        close(value(&elsewhere), open);
    }

    #[test]
    fn a_toolbox_is_never_worth_less_than_its_scrap() {
        let scrap = PRICE * SCRAPS;
        for luck in [0.0, 5.0, 50.0, 5000.0] {
            for production in [0.0, 1.0, 10.0, 100.0] {
                for margin in [-1.0, 0.0, 0.01, 1.0] {
                    for tools in [Vec::new(), vec![tool(Some("e"), "sickle", 30.0, 250.0)]] {
                        let s = snapshot(
                            vec![company("c", "grain", margin)],
                            vec![employee("e", "c", production, luck)],
                            tools,
                        );
                        assert!(value(&s) >= scrap - 1e-12);
                    }
                }
            }
        }
        // Without a scrap price there is no floor, and no wear to pay.
        let mut unpriced = farm(2.0, Vec::new());
        unpriced.scrap_price = 0.0;
        close(value(&unpriced), 500.0 * BONUS * POINT);
    }

    #[test]
    fn toolboxes_found_follow_the_projection() {
        // Luck 27 with Scavenger: 5.4 % an hour, no cap.
        let mut s = farm(27.0, Vec::new());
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
