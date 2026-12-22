/*
 *  THE SETTINGS, READ BEFORE THE TOOLS START
 *  The tools ask for their settings as they start, and Bridge.get answers
 *  at once: so the extension's storage is read first. The game's page goes
 *  on meanwhile, and its first answers (who the player is) can come before
 *  the read is done. GameData listens from here and holds what the game
 *  receives until every tool has said what it wants, and the start then
 *  takes what they want of it.
 */
if (Bridge.tap) GameData.listen(Bridge.tap, { hold: true });
await FrameLink.settled;
