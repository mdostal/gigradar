# Delivery plan

## Layers touched

| Layer | Rolodex | GigRadar | Mnemosyne |
| --- | --- | --- | --- |
| Contract | 1.6: relationship fields, `check`, safe writes | contacts port | none |
| Store | versions, remembered deletions | `contact_links`, `contacts_outbox` | twin layers |
| Service | bind address, write grant, one book | plug-in, history, check | current build as a service |
| Data | accept into the owner's book | match report, then link | remove bulk copy |

## Slices, in order

1. **Safe ground.** pm-00. Memory service is current, local and managed.
2. **Rolodex ready.** pm-01 to pm-04. Useful alone: trust tiers in the app, one running book.
3. **GigRadar sees Rolodex.** pm-05, pm-06, pm-07. Read-only, so it can be turned off with one config line.
4. **GigRadar writes, then moves in.** pm-08, pm-09.
5. **The twin.** pm-10, pm-11, pm-12. Runs beside slices 2 to 4.
6. **Joined up.** pm-13, pm-14.

```mermaid
graph LR
  accTitle: Story order
  accDescr: Rolodex first, then the GigRadar plug-in, with the twin track in parallel
  pm00 --> pm10 --> pm11 --> pm12
  pm01 --> pm02 --> pm03 --> pm04
  pm05 --> pm06
  pm03 --> pm06
  pm04 --> pm09
  pm06 --> pm07
  pm06 --> pm08 --> pm09
  pm07 --> pm13
  pm11 --> pm13
  pm09 --> pm14
  pm13 --> pm14
```

## Way back

Every GigRadar change sits behind `Config.contacts`. Removing the section returns to today's behaviour. No GigRadar person row is deleted or rewritten by the move.

## Traceability

| Asked for | Stories |
| --- | --- |
| GigRadar does not copy its full records into Mnemosyne | pm-10 |
| GigRadar plugs into Rolodex | pm-05 to pm-09 |
| Rolodex does people, notes and relationships | pm-01 to pm-04 |
| Mnemosyne layers the digital twin's memory | pm-00, pm-11, pm-12 |
| GigRadar keeps its own database | pm-05 (local default), pm-14 |
| Kept separate | pm-10, pm-14 |
