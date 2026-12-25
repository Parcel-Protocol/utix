import { Keypair } from "@stellar/stellar-sdk";
import type { FieldSearch } from "@/features/sep12-fields/types";

export const search = (query: string, overrides: Partial<FieldSearch> = {}): FieldSearch => ({
  query,
  group: "all",
  commonOnly: false,
  ...overrides
});

/** Used only to prove a secret key is refused and never echoed. */
export const secretSeed = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).secret();

/**
 * The names in the SEP-9 tables, copied from the specification separately from
 * `lib/sep9Fields.ts` so a slip in either list fails the test.
 */
export const specificationNames = {
  person: `family_name given_name additional_name address_country_code state_or_province city
    postal_code address mobile_number mobile_number_format email_address birth_date birth_place
    birth_country_code tax_id tax_id_name occupation employer_name employer_address language_code
    id_type id_country_code id_issue_date id_expiration_date id_number photo_id_front photo_id_back
    notary_approval_of_photo_id ip_address photo_proof_residence sex proof_of_income
    proof_of_liveness referral_id`.split(/\s+/),
  financial: `bank_name bank_account_type bank_account_number bank_number bank_phone_number
    bank_branch_number external_transfer_memo clabe_number cbu_number cbu_alias mobile_money_number
    mobile_money_provider crypto_address crypto_memo`.split(/\s+/),
  organization: `organization.name organization.VAT_number organization.registration_number
    organization.registration_date organization.registered_address
    organization.number_of_shareholders organization.shareholder_name
    organization.photo_incorporation_doc organization.photo_proof_address
    organization.address_country_code organization.state_or_province organization.city
    organization.postal_code organization.director_name organization.website organization.email
    organization.phone`.split(/\s+/),
  card: `card.number card.expiration_date card.cvc card.holder_name card.network card.postal_code
    card.country_code card.state_or_province card.city card.address card.token`.split(/\s+/)
} as const;
