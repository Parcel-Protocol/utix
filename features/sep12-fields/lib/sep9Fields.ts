import type { FieldGroup, KycField } from "@/features/sep12-fields/types";

const COUNTRY = "ISO 3166-1 alpha-3, e.g. USA";
const DATE = "ISO 8601 date, e.g. 1976-07-04";
const PHONE = "E.164, e.g. +14155550123";

type Row = Omit<KycField, "group">;

const person: Row[] = [
  { name: "family_name", alias: "last_name", type: "string", description: "Family name.", common: true, synonyms: ["surname"] },
  { name: "given_name", alias: "first_name", type: "string", description: "Given name.", common: true, synonyms: ["forename"] },
  { name: "additional_name", type: "string", description: "Middle name or any other additional name.", synonyms: ["middle_name"] },
  { name: "address_country_code", type: "string", description: "Country of the current address.", format: COUNTRY, common: true, synonyms: ["country", "country_code"] },
  { name: "state_or_province", type: "string", description: "State, province, region or prefecture.", synonyms: ["state", "province", "region"] },
  { name: "city", type: "string", description: "City or town.", synonyms: ["town", "locality"] },
  { name: "postal_code", type: "string", description: "Postal code of the current address.", synonyms: ["zip", "zip_code", "postcode"] },
  { name: "address", type: "string", description: "The whole address, including country, as one multi-line string.", common: true, synonyms: ["street", "street_address", "address_line_1"] },
  { name: "mobile_number", type: "string", description: "Mobile phone number with its country code.", format: `${PHONE}, unless mobile_number_format says otherwise`, common: true, synonyms: ["phone", "phone_number", "telephone"] },
  { name: "mobile_number_format", type: "string", description: "How mobile_number is written, such as E.164 or hash. E.164 is assumed when absent." },
  { name: "email_address", type: "string", description: "Email address.", common: true, synonyms: ["email", "mail"] },
  { name: "birth_date", type: "date", description: "Date of birth.", format: DATE, common: true, synonyms: ["dob", "date_of_birth", "birthday"] },
  { name: "birth_place", type: "string", description: "City, state and country of birth, as printed on the passport.", synonyms: ["place_of_birth"] },
  { name: "birth_country_code", type: "string", description: "Country of birth.", format: COUNTRY, synonyms: ["country_of_birth"] },
  { name: "tax_id", type: "string", description: "Tax identifier in the customer's country.", synonyms: ["ssn", "tin", "social_security_number"] },
  { name: "tax_id_name", type: "string", description: "Which kind of tax identifier tax_id holds, such as SSN or ITIN." },
  { name: "occupation", type: "number", description: "Occupation as a numeric code, not a job title.", format: "ISCO-08, 3 characters", synonyms: ["job", "profession"] },
  { name: "employer_name", type: "string", description: "Name of the employer.", synonyms: ["employer", "company"] },
  { name: "employer_address", type: "string", description: "Address of the employer." },
  { name: "language_code", type: "string", description: "Primary language.", format: "ISO 639-1, e.g. en", synonyms: ["language", "locale"] },
  { name: "id_type", type: "string", description: "Kind of identity document: passport, drivers_license, id_card and so on.", common: true, synonyms: ["document_type"] },
  { name: "id_country_code", type: "string", description: "Country that issued the identity document.", format: COUNTRY, common: true, synonyms: ["issuing_country"] },
  { name: "id_issue_date", type: "date", description: "When the identity document was issued.", format: DATE },
  { name: "id_expiration_date", type: "date", description: "When the identity document expires.", format: DATE, synonyms: ["id_expiry_date", "expiry_date"] },
  { name: "id_number", type: "string", description: "Number of the passport or identity document.", common: true, synonyms: ["passport_number", "document_number"] },
  { name: "photo_id_front", type: "binary", description: "Image of the front of the photo ID or passport.", common: true, synonyms: ["id_front", "id_photo"] },
  { name: "photo_id_back", type: "binary", description: "Image of the back of the photo ID or passport.", common: true, synonyms: ["id_back"] },
  { name: "notary_approval_of_photo_id", type: "binary", description: "Image of a notary's approval of the photo ID or passport." },
  { name: "ip_address", type: "string", description: "IP address of the customer's computer.", synonyms: ["ip"] },
  { name: "photo_proof_residence", type: "binary", description: "Image of a utility bill, bank statement or similar showing name and address.", synonyms: ["proof_of_address", "proof_of_residence", "utility_bill"] },
  { name: "sex", type: "string", description: "male, female or other.", synonyms: ["gender"] },
  { name: "proof_of_income", type: "binary", description: "Image of a document proving income." },
  { name: "proof_of_liveness", type: "binary", description: "Video or image proving the customer is a live person.", synonyms: ["selfie", "liveness"] },
  { name: "referral_id", type: "string", description: "Where the customer came from: an ID in another application, or a referral code.", synonyms: ["referral_code"] }
];

const financial: Row[] = [
  { name: "bank_name", type: "string", description: "Name of the bank, for regions without a unified routing system." },
  { name: "bank_account_type", type: "string", description: "checking or savings.", synonyms: ["account_type"] },
  { name: "bank_account_number", type: "string", description: "Number of the bank account.", common: true, synonyms: ["account_number", "iban"] },
  { name: "bank_number", type: "string", description: "The bank's number in its national system; the routing number in the US.", common: true, synonyms: ["routing_number", "sort_code", "bank_code"] },
  { name: "bank_phone_number", type: "string", description: "The bank's phone number with its country code.", format: PHONE },
  { name: "bank_branch_number", type: "string", description: "Number of the bank branch.", synonyms: ["branch_code"] },
  { name: "external_transfer_memo", type: "string", description: "Destination tag or memo that identifies a transfer outside Stellar.", synonyms: ["memo", "destination_tag"] },
  { name: "clabe_number", type: "string", description: "Bank account number in Mexico (CLABE).", synonyms: ["clabe"] },
  { name: "cbu_number", type: "string", description: "Bank (CBU) or virtual (CVU) account number in Argentina.", synonyms: ["cbu", "cvu"] },
  { name: "cbu_alias", type: "string", description: "Alias of a CBU or CVU." },
  { name: "mobile_money_number", type: "string", description: "Phone number of the mobile money account. It can differ from mobile_number.", format: PHONE },
  { name: "mobile_money_provider", type: "string", description: "Name of the mobile money provider." },
  { name: "crypto_address", type: "string", description: "Address of a cryptocurrency account.", synonyms: ["wallet_address"] },
  { name: "crypto_memo", type: "string", description: "Destination tag or memo that identifies a transfer.", replacedBy: "external_transfer_memo" }
];

const organization: Row[] = [
  { name: "organization.name", type: "string", description: "Full name as on the incorporation papers.", synonyms: ["company_name", "business_name"] },
  { name: "organization.VAT_number", type: "string", description: "VAT number. VAT is in capitals.", synonyms: ["vat"] },
  { name: "organization.registration_number", type: "string", description: "Registration number." },
  { name: "organization.registration_date", type: "string", description: "Date the organization was registered. SEP-9 types this one as a string." },
  { name: "organization.registered_address", type: "string", description: "Registered address." },
  { name: "organization.number_of_shareholders", type: "number", description: "Number of shareholders." },
  { name: "organization.shareholder_name", type: "string", description: "A shareholder: a person or another organization." },
  { name: "organization.photo_incorporation_doc", type: "binary", description: "Image of the incorporation documents." },
  { name: "organization.photo_proof_address", type: "binary", description: "Image of a utility bill or bank statement showing the organization's name and address." },
  { name: "organization.address_country_code", type: "string", description: "Country of the current address.", format: COUNTRY },
  { name: "organization.state_or_province", type: "string", description: "State, province, region or prefecture." },
  { name: "organization.city", type: "string", description: "City or town." },
  { name: "organization.postal_code", type: "string", description: "Postal code of the organization's address." },
  { name: "organization.director_name", type: "string", description: "Registered managing director.", synonyms: ["director"] },
  { name: "organization.website", type: "string", description: "Website." },
  { name: "organization.email", type: "string", description: "Contact email. Unlike the personal field, this is not email_address." },
  { name: "organization.phone", type: "string", description: "Contact phone number.", format: PHONE }
];

const card: Row[] = [
  { name: "card.number", type: "string", description: "Card number." },
  { name: "card.expiration_date", type: "date", description: "Expiration month. The year comes first.", format: "YY-MM, e.g. 29-11 for November 2029" },
  { name: "card.cvc", type: "string", description: "Security digits on the back of the card.", synonyms: ["cvv"] },
  { name: "card.holder_name", type: "string", description: "Name of the card holder." },
  { name: "card.network", type: "string", description: "Card brand, such as Visa or Mastercard." },
  { name: "card.postal_code", type: "string", description: "Postal code of the billing address." },
  { name: "card.country_code", type: "string", description: "Country of the billing address. Two letters here, unlike every other country field.", format: "ISO 3166-1 alpha-2, e.g. US" },
  { name: "card.state_or_province", type: "string", description: "State or province of the billing address.", format: "ISO 3166-2, e.g. US-CA" },
  { name: "card.city", type: "string", description: "City of the billing address." },
  { name: "card.address", type: "string", description: "The whole billing address as one multi-line string." },
  { name: "card.token", type: "string", description: "Token that stands in for the card in an external payment system." }
];

const inGroup = (group: FieldGroup, rows: Row[]): KycField[] => rows.map((row) => ({ ...row, group }));

export const SEP9_FIELDS: readonly KycField[] = [
  ...inGroup("person", person),
  ...inGroup("financial", financial),
  ...inGroup("organization", organization),
  ...inGroup("card", card)
];
