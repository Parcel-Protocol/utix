# SEP-12 KYC Field Reference

A searchable list of all 76 standard SEP-9 field names, which SEP-12 uses for
KYC, with their types, formats and how commonly anchors ask for them.

## The non-obvious decision

**A near miss is reported, not just matched.** Anchors match field names
exactly, and one they do not recognise tends to be ignored rather than refused.
A search box that quietly turns `firstName` into `first_name` would hide the bug
someone came here to find. So text written like a field name is judged as one:

- `birth_date` is confirmed as standard
- `firstName`, `date_of_birth` and `famly_name` are called out, with the closest
  standard name
- `photo_id_front_file_id` and `mobile_number_verification` are confirmed,
  because SEP-12 builds them by adding a suffix
- `organization.bank_name` is confirmed, because financial fields take that
  prefix for organizations

Ordinary words such as `passport` are only a search.

## “Commonly requested” is guidance

SEP-9 makes no field mandatory and does not say which are popular. The marks
here are this reference's judgement of what basic identity and bank payout
checks involve: name, address, contact details, date of birth, identity document
and bank account. They are not measured from live anchors. The anchor's
`GET /customer` response is always the authority, and the page says so.

## Easy to get wrong

- Country fields use three letters (`USA`), except `card.country_code`, which
  uses two (`US`).
- `occupation` is an ISCO-08 code, not a job title.
- `card.expiration_date` puts the year first: `29-11`.
- An organization's email is `organization.email`, not `email_address`.
- `crypto_memo` is deprecated in favour of `external_transfer_memo`.

## Error codes

| Code | Meaning |
| --- | --- |
| `query_too_long` | Over 100 characters |
| `secret_key_rejected` | An `S…` secret key was entered and discarded |
| `no_match` | Nothing matches the search and filters |
| `reference_unavailable` | The field list failed to download |

## Updating the table

Edit `lib/sep9Fields.ts`, the independent name list in `fixtures/`, and
`SEP9_VERSION` in `lib/format.ts`. A test fails if the two lists differ.

## Files

| Path | Responsibility |
| --- | --- |
| `schema.ts` | Query clean-up and secret key rejection |
| `lib/sep9Fields.ts` | The field table |
| `lib/fieldNames.ts` | Judging and suggesting names |
| `lib/sep12Fields.ts` | Filtering and ranking |
| `hooks/useSep12Fields.ts` | State; loads the table on first use |

## Threat boundary

- **Data sources:** The search text and filters, and a table bundled with the app. It asks for field names, never for anyone's KYC data.
- **Outbound requests:** None — runs entirely in the browser; searches never leave it.
- **Cannot sign or submit:** An `S…` secret key is refused by `schema.ts`; `__tests__/Sep12FieldsPanel.test.tsx` shows it is cleared and never displayed. The slice calls no signing or submission API and builds no transaction.
