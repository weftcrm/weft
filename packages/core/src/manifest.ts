// SPDX-License-Identifier: AGPL-3.0-only
// The migrations this code ships, compiled in, so that the app can tell how many
// migrations exist (and whether the database applied the same ones) without
// reading files at run time. A unit test and the migrate command check that this
// list matches packages/core/migrations exactly; when they differ, they print the
// entry to add.

export interface MigrationEntry {
  version: number;
  name: string;
  /** SHA-256 of the file, in hex. */
  checksum: string;
}

export const MIGRATIONS: readonly MigrationEntry[] = Object.freeze([
  {
    version: 1,
    name: "0001_foundation",
    checksum: "185816667902140139624cc6ff21fc4ef947c203d4ceda746b3ac7aa207dbf4b",
  },
  {
    version: 2,
    name: "0002_companies",
    checksum: "3a4c1039e256431d72a9a10ab7bda2381f118e7abbcdf8d9aa941fb2f15d4421",
  },
  {
    version: 3,
    name: "0003_sites",
    checksum: "511fd5038f7692f603fd12fa9392470f8496b7a6469b84a401e66888eecfb09f",
  },
  {
    version: 4,
    name: "0004_audit",
    checksum: "d2435c49c3b5d6fe04dec7c78d765a07e1db2918b23009a7275a875701688c0f",
  },
  {
    version: 5,
    name: "0005_owner",
    checksum: "59dbe925b93b9ff18ec60d48f946d40759a71367b63d1df79cab763aa1575e57",
  },
  {
    version: 6,
    name: "0006_jobs",
    checksum: "1ed134f2a52a5a3df3c1a3ee69f89040bd87d7d6ac07120cf8c146636aabd203",
  },
  {
    version: 7,
    name: "0007_two_factor",
    checksum: "72407131d90c6376f0b3509c4b457d508f109173845b979f2a946638946b05c1",
  },
  {
    version: 8,
    name: "0008_password_reset",
    checksum: "50dc827448fcaaa8daef26258afc7b570cc8245e990cc597b1913b38d333c336",
  },
  {
    version: 9,
    name: "0009_lockout",
    checksum: "cf7300d6d08291e8bf442fbe54d32c5838f9b3d9c57692d740d970a6628f5d77",
  },
  {
    version: 10,
    name: "0010_lockout_followup",
    checksum: "c25a6106807dbf4eb178c8506858dea3bea91fe32377940b02a7efd3163ed360",
  },
  {
    version: 11,
    name: "0011_grants",
    checksum: "e69dbe932b43e591288048ac526e60638151c4018515205b53ae582b6b047640",
  },
  {
    version: 12,
    name: "0012_grants_followup",
    checksum: "7af68cb44585d7a0d103a0599a6c742c4740c14289dd04ca04eb470ef4da19bb",
  },
  {
    version: 13,
    name: "0013_required_second_factor",
    checksum: "f667b0153b87e527d0b6cde26a2d8f00e1dcf8e07131cf961b2362c02daa052e",
  },
  {
    version: 14,
    name: "0014_disk_budget",
    checksum: "5b5a9759243f3322b194e812d805a44855e0d99ab5591d6cd5adfdc1d7c5ce4e",
  },
  {
    version: 15,
    name: "0015_contacts",
    checksum: "26de8dfce306307f8ac73ceab251382e06c8e2a89d04a8c064f83144cd389ef0",
  },
  {
    version: 16,
    name: "0016_contact_statuses",
    checksum: "aaea844db14d3d05102ef02e9763dc75766024549ac728c50d0dad4c7fb8e2bb",
  },
  {
    version: 17,
    name: "0017_duplicates",
    checksum: "23b2aee2b68c8b199643a81bbd42742bd29379002199737256637764ec9aeb95",
  },
  {
    version: 18,
    name: "0018_relations",
    checksum: "057c2fb01c74203e751ba3059f74f7b6b5f0700fbe60b997643b6bfc7cb918c7",
  },
  {
    version: 19,
    name: "0019_activities",
    checksum: "7e773890c53f2ca853f01a4c9cf2d347d85b585358a4f0acf0df30652decd0b8",
  },
  {
    version: 20,
    name: "0020_record_history",
    checksum: "067bf4f7776a647bff26ebfd484a19c9fb6c6d7b8112439c5132a47ca960833e",
  },
  {
    version: 21,
    name: "0021_record_type_contract",
    checksum: "e3e192cd2e0838db2a25da23e625c51b6b012e8df17af74ab2043d1f8218e841",
  },
  {
    version: 22,
    name: "0022_custom_fields",
    checksum: "32c377550323878272f1972286880aa0ae9755c0158f4b1b6a1b380aa7631080",
  },
  {
    version: 23,
    name: "0023_async_index_builds",
    checksum: "62b3fe8ea10e453b1a7fb690a0e6e74e8863157b3765bfa533d5c05eb5450d17",
  },
  {
    version: 24,
    name: "0024_files",
    checksum: "f39a926c3a78df70997aa823554262b35abcf441bff138bdf4f6279d28c12a7e",
  },
  {
    version: 25,
    name: "0025_file_grants",
    checksum: "1bb8ce0f18ca131fdf1e15c8faec69a5416aba94b9c367b2a7a933ae8feba555",
  },
  {
    version: 26,
    name: "0026_file_lifecycle",
    checksum: "06bbd56e30daa4ad1650ac55a09057cdfbcac005e87d3e3baeceb56df6c42397",
  },
  {
    version: 27,
    name: "0027_notifications",
    checksum: "4e5e4f2fa5be895a5439e87d432435c288799e5bf31411e61b32f19661d84b71",
  },
  {
    version: 28,
    name: "0028_notification_grants",
    checksum: "5f326cf06ff4ad1596bb5f299afeb7f7a276c120429a3bcbc416c14307b3c817",
  },
  {
    version: 29,
    name: "0029_appearance",
    checksum: "a10e0dc03ead4b0abd103c2c839892e468290b3fa22e8f13d31b1e4007690a9f",
  },
  {
    version: 30,
    name: "0030_appearance_grants",
    checksum: "f911bb7cdd5ff90461167b6a7405aad46784236e2489d0e3083d58abea3b5af7",
  },
  {
    version: 31,
    name: "0031_lockout_read_proof",
    checksum: "775c9aaa3e870023ed75ad1fed7883d7e825aefec0beb7da29b873ee9c3f7026",
  },
  {
    version: 32,
    name: "0032_plugin_lifecycle",
    checksum: "7564a65d76d70cfcbdfac2f099bf95e083f23238ba2f3cfc28af3374f9fd4c3a",
  },
  {
    version: 33,
    name: "0033_plugin_lifecycle_grants",
    checksum: "1eafc805e7896464b8b01ba1eafa52a4a26b3105034ddf3d114f0e9fe86fd883",
  },
  {
    version: 34,
    name: "0034_plugin_slot",
    checksum: "222299c5601316286413fbdabd374952fa13738dc14afaacd905e36e7447b963",
  },
  {
    version: 35,
    name: "0035_plugin_context",
    checksum: "6f3d5775f15d51cb41384f4e360002bfc8cc021db194582adcc0a29196f3cefd",
  },
  {
    version: 36,
    name: "0036_plugin_runner",
    checksum: "992ebb30743403872e66494732a156e6946e7d64c53bc6e09ff766fa9aaad306",
  },
  {
    version: 37,
    name: "0037_plugin_integrity",
    checksum: "cb7d36b49fef4e50b39a2d95b3cf964dce30323e30228264feacbab4c35deadb",
  },
  {
    version: 38,
    name: "0038_vendite_settings",
    checksum: "bfd4a73ebf8cd65f57834da3c0aa096e6ccfd06f0ba2922ebd7982f54255fb6c",
  },
  {
    version: 39,
    name: "0039_plugin_install_barrier",
    checksum: "d0588483b77b33e769e180bb6f8c8e8ca3cc5881c8ac5d2dd21e5aa2f5b7729d",
  },
  {
    version: 40,
    name: "0040_catalog_tax",
    checksum: "0ebdec15647d57b9e7ffe795e89e6dc183bd17dc7518b270c39c580a3890d780",
  },
  {
    version: 41,
    name: "0041_contact_directory",
    checksum: "a65b44c4722b2ac65513da6818a5d0a2c5504f3a44ea750e3ce58d8a7add5eed",
  },
  {
    version: 42,
    name: "0042_deals",
    checksum: "46fb639409050344622753ffe6ca413865ee2589cc56695916a978b0368d6815",
  },
  {
    version: 43,
    name: "0043_quotes",
    checksum: "015a4269ca5967eaaaad5c257ca1985bdcbfe8393074e0ca97041b5dd9598982",
  },
  {
    version: 44,
    name: "0044_quote_money",
    checksum: "e3e11e859f44fd810f2bab6ede6e815c76b34970643469a6667c9c87c56a9532",
  },
  {
    version: 45,
    name: "0045_quote_numbering",
    checksum: "10747b6b271eaa475430ed88b2c1ae5233ffc145560a1f5a203a3222fbfa366f",
  },
  {
    version: 46,
    name: "0046_quote_print",
    checksum: "f3eb5fbcf2a4ada28a96ba79040fbed3ad658ec351f09924f431a9b1b73f69a8",
  },
  {
    version: 47,
    name: "0047_quote_acceptance",
    checksum: "745efbef4be630c9e151d35e8efadc5e30fa5bc4f4f680f7c99cdc06aa9e70ed",
  },
  {
    version: 48,
    name: "0048_orders",
    checksum: "ee3d9e5acc8a3b3b451d4164a342b23f9f5b0c270536f225d6967bd1a4c08f62",
  },
  {
    version: 49,
    name: "0049_sales_bindings",
    checksum: "adf948bb4562169d916440d3eacee743eb0bef1c57db68208854898719f98d93",
  },
  {
    version: 50,
    name: "0050_acceptance",
    checksum: "9957ec9ea1dc0789bb9b9bf76df304d655c97178243f2e0e2fcc8610ff7334d5",
  },
  {
    version: 51,
    name: "0051_disk_data",
    checksum: "80923976cad6e4a035f5db3bd716e9380147fa18729ee231345713303b56794a",
  },
  {
    version: 52,
    name: "0052_acceptance_version",
    checksum: "5f3e8d7b044afe2c0f9ac74ad7b0c7f93e983bdd8fef992ef040cdf6ce319509",
  },
  {
    version: 53,
    name: "0053_credentials",
    checksum: "37c2e1ed32190ef757f0b296ef13e399141af8e60f0eca6faa05b37392612892",
  },
  {
    version: 54,
    name: "0054_tool_catalogue",
    checksum: "613da43c771869a91935f46f50a513563a3a210853ce028949598df2c62ea530",
  },
  {
    version: 55,
    name: "0055_confirmations",
    checksum: "73c6a49e0b435b6a77723b8f499e1bdd4617c755a0c743d19ed23769f3193796",
  },
  {
    version: 56,
    name: "0056_confirmation_delivery",
    checksum: "5ca204540cf562b586bca34a3d448f6df99ff10e273cf92e9dfe762c7c2b190d",
  },
  {
    version: 57,
    name: "0057_oauth",
    checksum: "5a32fbc00a83170218c260afd9cb4c9bedf1c103501bc043b4c7ac5a60375e33",
  },
  {
    version: 58,
    name: "0058_consent",
    checksum: "a2ddd60c9220030c824edbd4da8136796ab74ea3938498fb2d815f1d41f4278a",
  },
  {
    version: 59,
    name: "0059_assistant_reads",
    checksum: "80cf6ab82bce601c0c23b81bae4fc91772186eb7d2a90a95618165b4344f2d90",
  },
  {
    version: 60,
    name: "0060_assistant_writes",
    checksum: "ea925c59c6f79213ec2c4bc8508e1954bcb2327d33421d4573cd8d7cd0ddd27a",
  },
  {
    version: 61,
    name: "0061_personal_keys",
    checksum: "d4aca037996b348f9455b60f4541f2133ce1aad713aed4114c53947c59262bda",
  },
  {
    version: 62,
    name: "0062_assistant_sales",
    checksum: "581710e45552982acafdb02a9c270a12b5e67b2b15a3815452c4c6df50f8aeca",
  },
  {
    version: 63,
    name: "0063_sales_reviews",
    checksum: "56c89709381f0c80b0369e2a722d6d767a5c713ce9f9692e8bd92d13bf1f375c",
  },
  {
    version: 64,
    name: "0064_contact_directory_reads",
    checksum: "491d25a4b06032932a6152d286daa2861ed3fab368bdf01c6bf81c8163be8917",
  },
  {
    version: 65,
    name: "0065_plugin_assistant_read",
    checksum: "eb3067c1dba0009e6eac276a7afc9829ee829f05d4645732ad8b6a7be58bd2a5",
  },
  {
    version: 66,
    name: "0066_plugin_mcp_tools",
    checksum: "911cffcc73f9cacb37691cc13071f9803f227037388783490e959e177dd952b8",
  },
  {
    version: 67,
    name: "0067_plugin_card_reload",
    checksum: "12f157cbd7ff5476c6df861c6dfe21bafbbacebd76e443f1631d090aaab37ae4",
  },
  {
    version: 68,
    name: "0068_import_session",
    checksum: "9be03c649ed98e8920cbc2406cee6a8110830a73337e89373b80698bce8e0d72",
  },
  {
    version: 69,
    name: "0069_plugin_actions",
    checksum: "ed5ac9f3b50a67f8e5fb9efcefc9723c79df85966bee9075da5edebcde0c4c44",
  },
  {
    version: 70,
    name: "0070_record_subjects",
    checksum: "35b673816261c1812e1f1c789c23a8efcbf2a1a144f732f0a2e5af1eb8992184",
  },
  {
    version: 71,
    name: "0071_import_credentials",
    checksum: "187051c85c7f4fdab19c5de9b658e64a0d30f38de2037df401adf4bb2c7429ae",
  },
  {
    version: 72,
    name: "0072_automation",
    checksum: "1247f6615f4cba4ed26a0cee3ed2ebf701700856727eb008a570dea6f79cb109",
  },
  {
    version: 73,
    name: "0073_private_plugin_packages",
    checksum: "abd2afe0c987eab360b4981566138230a0ccc35278d0fbd5ae08d22da112f675",
  },
  {
    version: 74,
    name: "0074_team_import",
    checksum: "c33489141ca96e3981d2cb402440bbe0c61e6ac3ebf356ad621620dc68676522",
  },
  {
    version: 75,
    name: "0075_activity_outcomes",
    checksum: "1d8ad2c9b4a570fc8677d083d6d7acae2d1f04811d99015c1f17587fc7325e76",
  },
  {
    version: 76,
    name: "0076_plugin_upgrade",
    checksum: "62f63199b012d2103868a89fc6636828174b848b506694e411ae27aaf2e1d9b5",
  },
  {
    version: 77,
    name: "0077_private_assets",
    checksum: "2ce79cf4f34d5ba6dca26adb92a27467f3114a3b3d98529e4e1cf400901ec015",
  },
  {
    version: 78,
    name: "0078_connectors",
    checksum: "603bc4254ea189f07e9c34f3d02717be4f230c01fb21e7c2ab4443f5344d4b21",
  },
  {
    version: 79,
    name: "0079_plugin_reads",
    checksum: "f2b804e3742771a095680ccfc6a77baee3c94e4d206e4b169ddab87cc6551069",
  },
  {
    version: 80,
    name: "0080_active_customers",
    checksum: "8a0855bb5fdbf466301df340b67d4ba1d4c3ab6b7fb0c50ae228ca623a0e888e",
  },
  {
    version: 81,
    name: "0081_company_records",
    checksum: "ee6fd2e765a98e64e4b29aadc4b783c2cbbd6d099087d850300d9d3c793999b5",
  },
  {
    version: 82,
    name: "0082_line_extensions",
    checksum: "80ae94e6d23d5fa6908ddf7763e1f7d4852cf5f6bbb2c44be2f5736703035ced",
  },
  {
    version: 83,
    name: "0083_inbox",
    checksum: "2051cf5f4588252b4ce39f10d1716cf7334da10f64f24573f9d7e43d99edecaf",
  },
  {
    version: 84,
    name: "0084_plugin_reviews",
    checksum: "5a2e26e6f7b1649edc04577931ef409af0b836cb92a073ebebcd9e839bbcdf60",
  },
  {
    version: 85,
    name: "0085_consent_links",
    checksum: "813649816feed5e8aa9bdaa279ec017d6b6ba7bf0e99b32c52c136cbde0d05bc",
  },
  {
    version: 86,
    name: "0086_plugin_numbers",
    checksum: "ffcc74e5d41542d6fe3dd11e1768cbde2b6b5ad2741c235b86e0963a01f981f6",
  },
  {
    version: 87,
    name: "0087_import_dates",
    checksum: "e9cbc2338bcebfeb96c9ab03fb69c4be32710fe5b266d8a97a769df349b0b647",
  },
  {
    version: 88,
    name: "0088_payments",
    checksum: "6539878d1c0801cc5b7d3662e05d8f8f15ee4b76587a6691e4a4a4d484af25b8",
  },
  {
    version: 89,
    name: "0089_after_sales",
    checksum: "51d80f3f0ea0865c3ef3f013516ee9da07179c028fe18477ea7edc4dc135a62a",
  },
  {
    version: 90,
    name: "0090_conversations",
    checksum: "8a8fbe682010167f555fab587594cec30abd8ad7b1460a1160bad663e8dde5fc",
  },
  {
    version: 91,
    name: "0091_asset_import",
    checksum: "87ae90428fabf3176a6d950a9ea4b994bdbeb289353ebeaa895e0bf2d844af5e",
  },
  {
    version: 92,
    name: "0092_conversation_sequences",
    checksum: "e049ae682bc9474de4934dc0a8cec60d07efa4167155a5cd277958a4b4758534",
  },
  {
    version: 93,
    name: "0093_company_scope",
    checksum: "859361e3721b39a0343cf91a3637996cbcc719e20d1a3b8afa500697f9c7b131",
  },
  {
    version: 94,
    name: "0094_sequence_temporal_triggers",
    checksum: "208bb4bdd6576ea35b8ef28b5517d1d780320071e4b4b70325b8f2b5a6daf6db",
  },
  {
    version: 95,
    name: "0095_number_reservation",
    checksum: "597cc91d7bada9aa84d6855d6d56aa122a1da684c5956a8954f04e468d401cc1",
  },
  {
    version: 96,
    name: "0096_sequence_filters",
    checksum: "f99109ff0dcc8c3f8fe5423f9892c99d824010b8f8af967ab4a1a54a48d6b53e",
  },
  {
    version: 97,
    name: "0097_subject_sites",
    checksum: "9e55da17202e401cbd5cff448ef20a8dc197eda5d02561b35f103fa3314944e1",
  },
  {
    version: 98,
    name: "0098_ai_budget",
    checksum: "6b5f8cabc1c6dc575fc7c8c2a127da0c0ea93b419eb26f28aac2b01d138092bc",
  },
  {
    version: 99,
    name: "0099_conversation_attachments",
    checksum: "b438458ff169839ad05289ac43494d20f8570a5429a05fd902390667b95953b8",
  },
  {
    version: 100,
    name: "0100_model_viewer_assets",
    checksum: "ad26074ebc8adf18c26b90eec7223ab66ae10a899e58cebbabcd4fa1b9feddcf",
  },
  {
    version: 101,
    name: "0101_company_record_access",
    checksum: "3883e73d5dc4c3e3aa0f3c0910f333e1bc00b8f75d59e1b37d1ccc4a9cec4dea",
  },
  {
    version: 102,
    name: "0102_conversation_mail",
    checksum: "8ec31fbb42b898eecd3eceb345fb636b29353a24ce3304711ebefe62497f2cb6",
  },
  {
    version: 103,
    name: "0103_personal_accounts",
    checksum: "b404595b15f395ba09feaed7ba0a1f6d3db6e9fde1ca503b75bf24780cef2d20",
  },
  {
    version: 104,
    name: "0104_ai_provider_consent",
    checksum: "0bef2cd654e8d0a0a7ae9eae52671812ff812428b998894de94bf6d6b711596d",
  },
  {
    version: 105,
    name: "0105_connector_responses",
    checksum: "4565a138e3aaf54b41b19ff04d46d404a8701eb4cc0afb2224f1639b5fa72bf1",
  },
  {
    version: 106,
    name: "0106_google_calendar",
    checksum: "31a3d738a97726e6d0e97e8f5b0aaf7f4ecd17e765444cb649681997bfc35dcb",
  },
  {
    version: 107,
    name: "0107_person_rights",
    checksum: "32687e2f3885256f3e4b46507eaaae26f2d53290034cac4528af22560572cc58",
  },
  {
    version: 108,
    name: "0108_ai_provider_events",
    checksum: "c17492162c97dbc8b0a269f8a01da355585932058361578430043fa11cd59652",
  },
  {
    version: 109,
    name: "0109_consent_requests",
    checksum: "96ccab6d19af63c41d780fd9fae055cbf0ca0ea606e6d44b0a7845cd1e1ef17b",
  },
  {
    version: 110,
    name: "0110_meta_leads",
    checksum: "0a1e2abba6cbdf01c9445ae184ae107d1e3a303f54a469260bbce8ab144a5af3",
  },
  {
    version: 111,
    name: "0111_knowledge",
    checksum: "ae5d9c9f78bceb3d5dbcc37e11e82a4d4d9f4fcae3f64455928b715943de59f9",
  },
  {
    version: 112,
    name: "0112_whatsapp",
    checksum: "66c32d9220a4958d19179c22729d071a43aa5917261d351fa9b812eb85041420",
  },
  {
    version: 113,
    name: "0113_record_assistant",
    checksum: "78ac1b41caba1685b002bedeecfea424629021f51736ab1c38d1bc6b39bee388",
  },
  {
    version: 114,
    name: "0114_internal_history",
    checksum: "9e1362547305fefe6f055064dfe6ab93e5248a60ce35fb0a27084977e8599d37",
  },
  {
    version: 115,
    name: "0115_plugin_flows",
    checksum: "95bad0b94de6a76a2f65cad184ce1ed483bfd49329531743501f8d66dd601ed0",
  },
  {
    version: 116,
    name: "0116_sms",
    checksum: "9346a3455bcbb71e10174486cf82b34e42326366d8a4cb47e853d509c13f99eb",
  },
  {
    version: 117,
    name: "0117_direct_ai",
    checksum: "abc19eeac98787f2f22687bd0d51e2d2752f2514fb20f3adf5191ee44c4f9ce6",
  },
  {
    version: 118,
    name: "0118_web_lines",
    checksum: "f92606e3db40098c3f3dbb2c32ba0782b338b849e1c9bf63e2c30b52ea71891a",
  },
  {
    version: 119,
    name: "0119_consent_history_closed",
    checksum: "64439b5a7abc7031ac4cbd933454efe51be67921cee92d30453b8caf017f6d41",
  },
  {
    version: 120,
    name: "0120_record_ai_destinations",
    checksum: "92db6fa42794c2e032dee514e9dea0bb8390b4a5a3288ce3f8f61d4c47651f98",
  },
  {
    version: 121,
    name: "0121_flow_structure",
    checksum: "87e08aef258a6cfd94378f7ee709ddbb36a556f5b67e487da7ee89f878feaa39",
  },
  {
    version: 122,
    name: "0122_quote_signature",
    checksum: "1540d29f31217a9edd5cde500803382b114563d8242ebba520cb9a815e82a7b9",
  },
  {
    version: 123,
    name: "0123_quote_letters",
    checksum: "45f9f52ddddadceccfafba6bab2e59531e6cb917d6aee9345cd82a1ffc01e8ad",
  },
  {
    version: 124,
    name: "0124_purpose_erasure",
    checksum: "dede43f693936295bdf24dae5ccb64613f9e23800d1582964cbd7b1e12c7370d",
  },
  {
    version: 125,
    name: "0125_plugin_documents",
    checksum: "b967051cd8734dedebc2c7ccb03418cc7719f727a965afa9730a1743ae9a0f12",
  },
  {
    version: 126,
    name: "0126_original_owner",
    checksum: "f9e1104771807443138cce15ff5e2dca6709848c41de43406da160a4a657bf23",
  },
  {
    version: 127,
    name: "0127_web_reminders",
    checksum: "f3a475f15caed1ae5af462b4ac11b77583cd09aa5fd4594cd9736bd6092ed426",
  },
  {
    version: 128,
    name: "0128_record_permission",
    checksum: "2ca1feaed396b1f2c696637c0c1dc67a58adb3d9502e473bebd6b263f07be14a",
  },
  {
    version: 129,
    name: "0129_technical_holder",
    checksum: "5fdac649e8c7fee5daa06aa1110f2a501ca1cd2d4917bcd64fdcf135a7894b8e",
  },
  {
    version: 130,
    name: "0130_checked_lines",
    checksum: "a3876af69ff13d800aee73288173ed03bae90decb58e32329c12cf2a48bd8e2a",
  },
  {
    version: 131,
    name: "0131_interactive_operations",
    checksum: "a41aae2b89e6ef21f6771854baeb821926d8338d9e055ce4c4baa59665956777",
  },
  {
    version: 132,
    name: "0132_larger_card",
    checksum: "662aca9d0b478ac4fc2cb66fa30028dac5f58efeea10d5361d2c48ed3621a781",
  },
  {
    version: 133,
    name: "0133_record_series",
    checksum: "f21ac702e4650571acb108ee16139bf5e25d7d721cf60fc34471eb3a21be4873",
  },
  {
    version: 134,
    name: "0134_sheet_access",
    checksum: "4cd848b7a58d5a46112aa9d05ff0ce0e1e4179f10a298886175006c2ef5426dd",
  },
  {
    version: 135,
    name: "0135_interactive_person",
    checksum: "55b7c7fd8cb571c9b981ddb9558604c49f805ab5666e6b335c151ad62ecd1b15",
  },
  {
    version: 136,
    name: "0136_catalog_line_kinds",
    checksum: "2d283ef196d31e386553d6153255c9977188b622b8a6a1ae01f5904fd69ec008",
  },
  {
    version: 137,
    name: "0137_linked_records",
    checksum: "3abeba6059e40ab5f2eec0949b5dc43a86e65b244812e800773a525dd9be73ee",
  },
  {
    version: 138,
    name: "0138_quote_proposal",
    checksum: "253aeb06517c3250b0e45817b114df8130d8c782f74890216c6a74750c4a987a",
  },
  {
    version: 139,
    name: "0139_settings_import",
    checksum: "218df4765b1b2d10794a19f24b291179a9504494efa7b8699f5745822f507478",
  },
  {
    version: 140,
    name: "0140_conversation_alerts",
    checksum: "74ca68a360a6168ad20585bc42d073c10b5e93ad11c44eef8ea6ee7c6be227a5",
  },
  {
    version: 141,
    name: "0141_older_plugin_entries",
    checksum: "ade0f5eea3e8316561c2a3463b1ef3b8a04ad21056e69bdcf07b192b43267795",
  },
  {
    version: 142,
    name: "0142_merged_contacts",
    checksum: "4aff586f567bd1d72f033ab5c1371bd422f687ac1248780e25d085126d171fe3",
  },
  {
    version: 143,
    name: "0143_personal_documents",
    checksum: "d472a1588733704db4f2e7e1727ba3862fdb3f2d6e23ccef0621c1b3fe19c8f3",
  },
  {
    version: 144,
    name: "0144_contact_handover",
    checksum: "3ce6655b71273d382f02eb43aa1e05ea6db0c5e9484a25f99a42f4db1e876e88",
  },
  {
    version: 145,
    name: "0145_personal_document_links",
    checksum: "47a7a4d7650df874aebe4c9522cdd5877539b329401f5c62a2bb1171d09838e4",
  },
  {
    version: 146,
    name: "0146_contact_take",
    checksum: "21acd60a234a0f2d0d4927a244ab5993e528ec11ae71b5918df3a0ef0113bd0c",
  },
  {
    version: 147,
    name: "0147_rights_people",
    checksum: "c2a4ca9331b55847b47b568a1053d88725f72a8bedef12a0034c54e3e03cd5be",
  },
  {
    version: 148,
    name: "0148_person_erasure",
    checksum: "62f979c5e447beb96b394922b31bec2981ac71accd28cbbbf8efc082d84fdfb7",
  },
  {
    version: 149,
    name: "0149_person_export",
    checksum: "bb92b1961ab84fe391f5981f798142aea5e960a48c1802dd54757889f68b48aa",
  },
  {
    version: 150,
    name: "0150_rooms_reads",
    checksum: "8c8592fcc8a4d4bd210017b13b04355418e668899dfa23d78df3fdf06d175f21",
  },
  {
    version: 151,
    name: "0151_contact_handover_group",
    checksum: "e859589fff7769ec2fdf1c6251f53e00e26c506133050f0d8f782d9ac89e67fe",
  },
  {
    version: 152,
    name: "0152_proposal_key",
    checksum: "fdf0af32ff6f8154f03bdf51e92d4c12dd82c6f1c1d0d4465e42dc3517070ee3",
  },
  {
    version: 153,
    name: "0153_production_parts",
    checksum: "4afcb988fcfab1b072c6bde16c8c63d79f2b123e779a8db76166fda47f0633d5",
  },
  {
    version: 154,
    name: "0154_change_appointment",
    checksum: "32f2e5436b4178845e68d921e98be87c1e0cf90d36a901d5282565c6b70adcc1",
  },
  {
    version: 155,
    name: "0155_shop_agenda",
    checksum: "8bc9fc84370cf290ade2cf9b91843d1595267c3807376a2d6cecd35d85c8bafc",
  },
  {
    version: 156,
    name: "0156_opening_hours",
    checksum: "ef476ea58ad6415dc8f4ddfdda8c450b55d65a8d3de146d236c735e95b8fe4f6",
  },
  {
    version: 157,
    name: "0157_conversation_queue",
    checksum: "4adf61501fa13071b5c5e711d3c8d669911c2d1c912651f21f1c296d0a561646",
  },
  {
    version: 158,
    name: "0158_conversation_start",
    checksum: "b2e7e5a335d02543aa821a8a401355db94100beed91b9033c64b7fd20fc376fc",
  },
  {
    version: 159,
    name: "0159_contact_details",
    checksum: "03f52fead895f6052f3f6b172de7e2acc9442ff681c2543734d37fc6341b483d",
  },
  {
    version: 160,
    name: "0160_collect_imported",
    checksum: "a070901aa4dc914cff17fb160ff63eae1c425ecd0c30ffe372a4563e50ce5fa9",
  },
  {
    version: 161,
    name: "0161_receivables",
    checksum: "779176236995f75b59c6a758f032aa2c3eb404c28d04b7eb1a9e3e59591af2e0",
  },
  {
    version: 162,
    name: "0162_site_key",
    checksum: "1a8d39399027129ea6ed6aa37bb4217ff19f6514836cd9057e53a6caa3dc4ac9",
  },
  {
    version: 163,
    name: "0163_plugin_cards",
    checksum: "4b2bcc4b54421740dd1e094ad789659af8de852f3d0fbd46b38b3c3d1350b2f1",
  },
  {
    version: 164,
    name: "0164_address_suggestions",
    checksum: "6da6a7d7a7b006c87390ecab534917c9da4f826a7883eb2a2daac2bb7844c44d",
  },
  {
    version: 165,
    name: "0165_site_booking",
    checksum: "559068f60172cc56c2c1a64daabb89f78165c09427024b796257c1d686f5d821",
  },
  {
    version: 166,
    name: "0166_order_sheets",
    checksum: "c8ab5e36a25b73682a021bb7f62703fcf9fb59dadb37f7b9d0475b307483658c",
  },
  {
    version: 167,
    name: "0167_supplier_sheets",
    checksum: "8e3c18e467d6f886d42a8559a1c5e5f8f555161aa59feaaac5f4e0efa1268ecd",
  },
  {
    version: 168,
    name: "0168_line_price",
    checksum: "fef4e1357cccdefe8225cff540f5d5e99e9942f8cae1c99840b4adf61be54c5f",
  },
  {
    version: 169,
    name: "0169_quote_discounts",
    checksum: "25942f731c732073990f39cb0e09bd5de6549c1784e45ec1c06717978dd28de4",
  },
  {
    version: 170,
    name: "0170_whatsapp_and_contact_mail",
    checksum: "43378fb073a08d52db69f5354266e2ab5b2ef7a105c4a58950913708d86aae3e",
  },
  {
    version: 171,
    name: "0171_plugin_start_order",
    checksum: "fc860c9313d7936e8284abe096665f61a872e354cc42467521dbc0c5a9a58805",
  },
  {
    version: 172,
    name: "0172_contact_and_sales",
    checksum: "7952798187430272e5a3a289431f988613ccbb28fb775bb67d9e2f4ff9d7df09",
  },
  {
    version: 173,
    name: "0173_unrecorded_author",
    checksum: "8f9b6d7246e44add380a222f4fbde17f304039f9680b284cab542f91e19c4206",
  },
  {
    version: 174,
    name: "0174_order_cancellation",
    checksum: "874260fec528767c07cbe4a8bc4c04171279d6ef5d1d608c56299dce802176a4",
  },
  {
    version: 175,
    name: "0175_unrecorded_sales",
    checksum: "73a8b3ca2e57c6d79c75d3b6ed8c546b0181de9c95331cf6d95ba703c108508f",
  },
  {
    version: 176,
    name: "0176_tax_included_regime",
    checksum: "0e5e26b697f13136880463d49e93c98274d5fa22c1f3fd08bab862c5fd660a6c",
  },
  {
    version: 177,
    name: "0177_balance_to_verify",
    checksum: "bd5956d0643a05802b3104a6f36785e48c48dff22be3da057d21186b65ac1ca8",
  },
  {
    version: 178,
    name: "0178_unrecorded_original",
    checksum: "912f25e886e8582ac61ecfc12d660e1698e7d3aa945775681cee6eac728f32d6",
  },
  {
    version: 179,
    name: "0179_sales_originals",
    checksum: "36013b75c72f8b59db031999a99a3a950784ba8d7a97eda9a13b7a7524cbec07",
  },
  {
    version: 180,
    name: "0180_named_signer",
    checksum: "9edda1ba4fb2fa2a9c17b0a223024246accdfdb95c9ab3e5fcc82f7ab4761715",
  },
  {
    version: 181,
    name: "0181_price_surcharges",
    checksum: "54f39c3d1949db712598e92c3c44b7a331fe1e5914b62eb5f1e9eb7228bd61fe",
  },
  {
    version: 182,
    name: "0182_quote_email",
    checksum: "6db2c1aa41c2c5ea5d9346a1141990b675b378caf3417738f92cdcd529d89ba1",
  },
  {
    version: 183,
    name: "0183_imported_order_cancellation",
    checksum: "3c39a0d17ecca5b2965603c7f953838bbd53fd475dc07632ba6210ff3a8c5282",
  },
  {
    version: 184,
    name: "0184_free_line_and_calendar",
    checksum: "773986eae94b3b0c25c013539bf143451f566413fb6a8acdc4dc5d0a649e22d4",
  },
  {
    version: 185,
    name: "0185_order_delivery",
    checksum: "487b13b46acb4901539b1a9eb67a561cdf414ca48ecaf136b2ee2f3b3b756a1b",
  },
  {
    version: 186,
    name: "0186_sales_erasure_hold",
    checksum: "6236f863ec787c511ba5f44dadec4dcf210f105e0a48bb5f83f213e65fb1b74e",
  },
  {
    version: 187,
    name: "0187_sales_erasure_recovery",
    checksum: "9cccc7405c2d7f189308291b36627a74c996b580cb97d017066e7ee7a56948a6",
  },
  {
    version: 188,
    name: "0188_replay_merge_chain",
    checksum: "09478bf2405695b568a0adb6a138ce39648c97fa35adeedd4dd4c302e3f13699",
  },
  {
    version: 189,
    name: "0189_open_rights",
    checksum: "65b51b0c759ae6a4d40656ef0d477c26fc4e26cc6282ac152a27b570d61b22b7",
  },
  {
    version: 190,
    name: "0190_contact_status_counts",
    checksum: "f862500aa635740b285dc6846dca6ebf5ae6a512e0714481628ddf4bbe678b65",
  },
  {
    version: 191,
    name: "0191_long_sale_terms",
    checksum: "9d3639da903031ad00dd792e9cd68a71a0d24c45c9c6747fbffa9cf76ba7ca81",
  },
  {
    version: 192,
    name: "0192_erased_contact_reads",
    checksum: "e61beb7d2626c0f744c8e8494acf7777a906e42354bddf5931be3c3617341408",
  },
  {
    version: 193,
    name: "0193_contact_field_preview",
    checksum: "6651b4e48211927524da4eec641b5e1f52f15904ee8a8cdbfc11126c0baa6ecb",
  },
  {
    version: 194,
    name: "0194_quote_privacy",
    checksum: "5b8d8760f3d6298d6c814dffc7f09fe42c45af22142ad4b46dbfb92985d1f2ef",
  },
  {
    version: 195,
    name: "0195_latest_reprint",
    checksum: "30f223443c06aeed3b827214400ab8e9ed079afaadd5c5453d80edc0ed327893",
  },
  {
    version: 196,
    name: "0196_conversation_checks",
    checksum: "9e95d432ac2d7f6a6894fb74a5e6026a6237dfc44fcc04ec2da6a10adcb91c91",
  },
  {
    version: 197,
    name: "0197_erased_page_checks",
    checksum: "0ffddcf69b4280916a07873ca344e8ec8d58dce128ee27796f06635a53d13d9c",
  },
  {
    version: 198,
    name: "0198_contact_field_values",
    checksum: "23a543f5686ae42965c6d5f142f215935d41f5be86e359f65a7524071caf1820",
  },
  {
    version: 199,
    name: "0199_erased_import_digests",
    checksum: "ea12eb7ca1ee05293eee6b8bb66029aff9d2639467a688360c41acff96d40cbf",
  },
  {
    version: 200,
    name: "0200_record_type_drafts",
    checksum: "8690cd4215a5b8d00478c5c6b2525478a575d078cf08f4cf6d48fe0dbd02c89b",
  },
  {
    version: 201,
    name: "0201_quote_editions",
    checksum: "032692a355314a8d1326284b032d2938a7bd809b0aa5e879d7eb295f94d12a31",
  },
  {
    version: 202,
    name: "0202_paper_review",
    checksum: "6424e1acea20f88331a22dd3a5f488db506f7917129e51d3c168d9cd564a7133",
  },
  {
    version: 203,
    name: "0203_payment_reversals",
    checksum: "83e21bddc44c5b19d80b5b544ff2a8e5de40cc61a98a0fef6d0713ab58de0ad7",
  },
  {
    version: 204,
    name: "0204_record_forms",
    checksum: "b6507e9e35fe0e7d495020794bd37cac7d6b12875361271314747a2bec503d46",
  },
  {
    version: 205,
    name: "0205_automation_revisions",
    checksum: "4ff429ac695d087a4b718549f0d556a32fe195c7f53f126a0238efdc2640c745",
  },
  {
    version: 206,
    name: "0206_automation_catalog",
    checksum: "9550e801c4334812dafe27c65059ffddba6618ce29d2fd69376f530fb0e8e19a",
  },
  {
    version: 207,
    name: "0207_automation_tasks",
    checksum: "58030729fcb7655bb8b12fafd252623162f7161d5950e633f15caa92fd76bb82",
  },
  {
    version: 208,
    name: "0208_automation_effects",
    checksum: "776961c73d6393050f4847a663a682bff218de20b323d88025f753a6093aa506",
  },
  {
    version: 209,
    name: "0209_record_automations",
    checksum: "2d6fa55d2e164f287aa0ada9208e9ebeb3091446345a0ab93a73714bb11dc9ee",
  },
  {
    version: 210,
    name: "0210_contact_reports",
    checksum: "c40d7c92eefdb42ea7a0270ffc4da251f8ce758557aee3f4eb53010a6c68b836",
  },
  {
    version: 211,
    name: "0211_sequence_responsibility",
    checksum: "42ddda3ced494fd197d75583323aedba296054ae1bf4f19bec4e81d6a0d3972e",
  },
  {
    version: 212,
    name: "0212_automation_service",
    checksum: "e6cea812d48da90c32f0a24ae568236ee43e1ca1b837923065ba2e0933873540",
  },
  {
    version: 213,
    name: "0213_automation_recovery",
    checksum: "df17232cb825ff923b16ca4d00f3fbcaa7c0623e7a5c10cbcac02fec51eafd17",
  },
  {
    version: 214,
    name: "0214_automation_composer",
    checksum: "239c5be42b8ed8bb1e6400073f18ce98895a3edad9a0b4890080e73cfa2dc74a",
  },
]);
