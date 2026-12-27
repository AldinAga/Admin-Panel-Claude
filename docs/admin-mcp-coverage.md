# Admin MCP: pokrivenost alata (modul, alati, stanje)

Izvor istine su `apps/admin-mcp/src/{tools,hotel-tools,pos-tools}.ts` i snapshot-i
`hotel-contract.snapshot.json` (hotel, ruta po ruta) i `pos-contract.snapshot.json` (POS, ruta po ruta).
Pravilo vlasnika: MCP nikad ne dira novac (placanja, povrati, popusti, zatvaranje racuna ili dana, smene, fiskal, kasa,
cene racuna na dokumentu). Citanja su klasa `read`, svaka izmena je `sensitive` (pregled + `confirm_token`).

Oznake stanja: **ima alat**, **namerno izostavljeno** (razlog), **nedostaje**.

## Hotel (28 GET + 14 izmena u snapshotu)

Svaka ruta iz snapshota ima alat. Nista ne nedostaje.

| Modul | Alati | Stanje |
|---|---|---|
| Hoteli (lokalno) | `list_hotels` | ima alat |
| Tipovi jedinica | `list_hotel_unit_types`, `create_hotel_unit_type`, `update_hotel_unit_type` | ima alat |
| Jedinice | `list_hotel_units`, `create_hotel_unit`, `update_hotel_unit`, `set_hotel_unit_cleanliness` | ima alat |
| Cenovnici | `list_hotel_rate_plans`, `list_hotel_rate_days`, `create_hotel_rate_plan`, `update_hotel_rate_plan`, `set_hotel_rate_days` | ima alat (cene po noci su cenovnik, ne racun; `board` hotel odbija kljucu) |
| Rezervacije | `list_hotel_reservations`, `get_hotel_reservation`, `list_hotel_reservation_messages`, `book_hotel_reservation`, `cancel_hotel_reservation` | ima alat (kompanija i garancija odbijeni kljucu; otkazivanje ne vraca novac) |
| Gosti | `search_hotel_guests`, `update_hotel_guest` | ima alat (e-posta gosta odbijena kljucu) |
| Recepcija, kuce | `get_hotel_calendar`, `get_hotel_front_desk_board`, `get_hotel_housekeeping_board`, `list_hotel_maintenance_issues` | ima alat |
| Poslovni dan | `get_hotel_business_day`, `list_hotel_business_days`, `get_hotel_closed_business_day` | ima alat (samo citanje) |
| Izvestaji | `get_hotel_occupancy_report`, `get_hotel_revenue_report`, `get_hotel_daily_report`, `get_hotel_tourist_tax_report` | ima alat (samo citanje) |
| Zahtevi za rezervaciju | `list_hotel_booking_requests`, `get_hotel_booking_request_count` | ima alat |
| Firme, folio | `list_hotel_companies`, `get_hotel_company`, `get_hotel_folio`, `list_hotel_folio_documents`, `get_hotel_folio_document` | ima alat (samo citanje) |
| Pravni profil | `get_hotel_legal_profile` | ima alat (samo citanje; izmena `PUT /legal-profile` je odbijena kljucu) |
| Sajt | `get_hotel_site`, `create_hotel_site_page`, `update_hotel_site_page`, `replace_hotel_site_blocks` | ima alat (nacrt; objavljivanje, domen, galerija nisu dostupni kljucu) |

Namerno izostavljeno (hotel ih odbija kljucu, u snapshotu su pod `rejected`): prijava i podesavanje, licenca, korisnici,
MCP kljucevi, online i poslovna podesavanja, faktura firmi (`company-invoice`), portal i card link, ciscenje (cleaners),
hub, iCal, POS uredjaji, SEF dokumenti. Novac: placanja, povrat, check-in i check-out, zatvaranje poslovnog dana
nisu u snapshotu kao otvorene rute i nemaju alat.

## POS (36 GET + 63 izmene u snapshotu)

| Modul | Alati | Stanje |
|---|---|---|
| Restorani (lokalno) | `list_pos_restaurants` | ima alat |
| Meni, kategorije | `list_pos_categories`, `create_`, `update_`, `deactivate_`, `delete_pos_category` | ima alat |
| Meni, proizvodi | `list_pos_products`, `get_pos_product`, `create_`, `update_`, `delete_pos_product`, `add_pos_product_variant` | ima alat (cena artikla menija je cenovnik, ne cena racuna) |
| Modifikatori | `list_pos_modifier_groups`, `create_/update_/delete_pos_modifier_group`, `add_/update_/delete_pos_modifier`, `assign_/unassign_pos_modifier_group` | ima alat |
| Cenovnici | `upsert_pos_price_list`, `list_pos_tax_profiles` (citanje) | ima alat; poreski profili se ne menjaju (POS odbija kljucu) |
| Slike | `POST /catalog/categories/:id/image`, `POST /catalog/products/:id/image` | namerno izostavljeno: slika/upload (multipart; koristi se `imageUrl`) |
| Zalihe, jedinice mere | `list_pos_units`, `get_pos_unit`, `create_/update_/delete_pos_unit` | ima alat (`get_pos_unit` dodat) |
| Zalihe, magacini | `list_pos_warehouses`, `get_pos_warehouse`, `create_/update_/delete_pos_warehouse`, `set_pos_default_warehouse` | ima alat (`get_pos_warehouse` dodat) |
| Zalihe, dobavljaci | `list_pos_suppliers`, `get_pos_supplier`, `create_/update_/delete_pos_supplier` | ima alat (`get_pos_supplier` dodat) |
| Zalihe, artikli | `list_pos_inventory_products`, `get_pos_inventory_product`, `create_/update_/delete_pos_inventory_product`, `set_pos_opening_balance`, `set_pos_product_ingredients` | ima alat |
| Zalihe, kretanja | `list_pos_stock_levels`, `list_pos_stock_movements`, `get_pos_reorder_report`, `record_pos_adjustment`, `record_pos_wastage`, `record_pos_transfer` | ima alat |
| Nabavka | `list_/get_pos_purchase_order(s)`, `create_/update_/delete_/submit_/receive_/cancel_pos_purchase_order`, `list_pos_stock_receipts`, `create_pos_stock_receipt`, `post_pos_stock_receipt` | ima alat |
| Popis | `list_pos_stock_counts`, `get_pos_stock_count`, `create_/start_/complete_/post_pos_stock_count`, `set_pos_stock_count_line` | ima alat |
| Lokacije | `list_pos_locations`, `get_pos_location` | ima alat (`get_pos_location` dodat) |
| Prostorije | `list_pos_areas`, `get_pos_area`, `create_/update_/delete_pos_area` | ima alat (`get_pos_area` dodat) |
| Stolovi | `list_pos_tables`, `get_pos_table`, `create_/update_/delete_pos_table`, `set_pos_table_status` | ima alat (`get_pos_table` dodat) |
| Raspored | `list_pos_roster`, `create_pos_roster_entry`, `delete_pos_roster_entry` | ima alat |
| Narudzbine | `list_pos_orders`, `get_pos_order` | ima alat (samo citanje) |
| Narudzbine, stavke | `GET /orders/:id/item-balances` | namerno izostavljeno: novac (stanje naplate po stavkama racuna); `POST /orders/:id/items` POS odbija kljucu (#583) pa ga nema ni u snapshotu |
| Zaposleni | `list_pos_employees`, `get_pos_employee`, `list_pos_employee_roles`, `update_pos_employee`, `delete_pos_employee` | ima alat (`list_pos_employee_roles` dodat; samo deaktivacija, nikad vlasnik, e-posta, PIN, uloge, novi zaposleni) |
| Moduli | `list_pos_modules`, `list_pos_module_audit`, `set_pos_module` | ima alat (`list_pos_module_audit` dodat; zasticeni moduli se ne gase, vidi `PROTECTED_MODULES`) |
| Popust na narudzbinu | `POST /payments/discounts` | namerno izostavljeno: novac |

Namerno izostavljeno jer POS odbija kljucu (nema ih u snapshotu): podesavanja restorana i pravnog lica, uredjaji, uloge i
dozvole, PIN, kreiranje zaposlenih, dostava, obavestenja, kljucevi, sinhronizacija, QR tokeni stolova. Novac nikad:
placanja, povrati, smene, fiskal, kasa, zatvaranje racuna i dana.

## Centralni Admin (admin-api, `tools.ts`)

Nema snapshota ruta za admin-api; spisak je iz `tools.ts`, a `contract.spec.ts` cita izvor admin-api. Pokrivenost po
modulu nije proveravana ruta po ruta, pa "nedostaje" ovde nije utvrdjeno.

| Modul | Alati | Stanje |
|---|---|---|
| Pregled i dnevnik | `get_dashboard`, `get_dashboard_trends`, `list_audit_events`, `list_outbox`, `discard_outbox_event`, `send_test_alert` | ima alat |
| Klijenti | `list_clients`, `get_client`, `create_client`, `update_client`, `get_client_billing_summary` | ima alat |
| Proizvodi, planovi | `list_/get_product(s)`, `get_product_catalogue`, `create_/update_product`, `list_plans`, `get_plan`, `create_/update_plan` | ima alat (ne menjati u ovom talasu) |
| Pretplate | `list_subscriptions`, `get_subscription`, `list_client_subscriptions`, `get_client_subscription`, `preview_subscription_rights`, `create_/update_subscription`, `set_subscription_status`, `set_subscription_discount`, `extend_period`, `issue_owner_invite` | ima alat (ne menjati u ovom talasu) |
| Instalacije, flota | `list_installations`, `get_installation`, `create_installation_code`, `revoke_installation`, `set_installation_channel`, `list_fleet`, `get_fleet_installation`, `list_heartbeats`, `list_heartbeats_daily`, `list_silent_events`, `list_crash_reports`, `get_crash_report` | ima alat |
| Izdanja | `list_releases`, `list_release_targets`, `set_release_target`, `clear_release_target` | ima alat |
| Tokeni i kljucevi | `list_service_tokens`, `revoke_service_token`, `list_signing_keys`, `rotate_signing_key`, `revoke_signing_key` | ima alat |
| Operateri | `list_operators`, `get_operator`, `update_operator` | ima alat |
| Fakture, knjizne obavesti | `list_/get_invoice(s)`, `create_invoice`, `void_invoice`, `retry_invoice_delivery`, `list_/get_credit_note(s)`, `create_credit_note` | ima alat |
| Uplate, banka | `list_payments`, `get_payment`, `create_payment`, `allocate_payment`, `reverse_payment`, `list_bank_imports`, `list_bank_import_lines`, `create_bank_import`, `ignore_bank_line`, `post_bank_line`, `post_exact_bank_lines` | ima alat (ovo je naplata Admin Panela sopstvenim klijentima, ne novac restorana ili hotela) |
