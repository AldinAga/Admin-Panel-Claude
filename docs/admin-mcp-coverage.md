# Admin MCP: pokrivenost alata (modul, alati, stanje)

Izvor istine su `apps/admin-mcp/src/{tools,hotel-tools,pos-tools}.ts` i snapshot-i
`hotel-contract.snapshot.json` (hotel, ruta po ruta) i `pos-contract.snapshot.json` (POS, ruta po ruta).
Pravilo vlasnika: MCP nikad ne dira novac (placanja, povrati, popusti, zatvaranje racuna ili dana, smene, fiskal, kasa,
cene racuna na dokumentu). Citanja su klasa `read`, svaka izmena je `sensitive` (pregled + `confirm_token`).

Oznake stanja: **ima alat**, **namerno izostavljeno** (razlog), **nedostaje**.

## Hotel (41 GET + 14 izmena u snapshotu)

Svaka ruta iz snapshota ima alat. Dodato 28.12.2026 (samo citanje, ruta koju kljuc sme da cita): `get_hotel_business_settings`, `get_hotel_check_out_preview`, `get_hotel_change_dates_preview`, `list_hotel_card_links`, `list_hotel_users`, `get_hotel_online_settings`, `get_hotel_portal_settings`, `list_hotel_cleaners`, `get_hotel_hub_status`, `list_hotel_ical_conflicts`, `list_hotel_ical_feeds`, `list_hotel_pos_devices`, `list_hotel_site_versions`. Novac je samo za citanje (poslovna podesavanja, pregled odjave i promene datuma, linkovi za karticu).

Jos nema alata, jer hotel to kljucu ne dozvoljava ili ruta nije u hotel masteru: predracun (`POST /stays/:id/folio/documents`, kljuc dobija 403), test (trening) rezim (`/settings/training-mode` je na grani `phase-proforma-testmode`; PUT je `@RejectApiKey`, alata za upis nikad nece biti), e-Turista (`/eturista/*` na grani `phase-eturista-*`, `@RejectApiKey`), stanje licence (`/licence`, `/licence/details` su `@RejectApiKey`: treba odluka hotela, nova ruta bez te oznake). Nema ni alata za 15 hotelskih ruta za izmenu koje kljuc sme (potvrda i ponuda zahteva za rezervaciju, firme, zadaci ciscenja, blokade jedinica, kvarovi, iCal): to je posebna grupa, treba im snapshot sa hotel mastera (`hotel-contract.snapshot.json` je sa grane `phase-mcp-allow`). `GET /reservations/:id/ips-qr`, galerija, `GET /media/:sha256` i `GET /reservations/:id/online-checkin` su izostavljeni (platni nalog, binarni fajl, licni podaci gosta).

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

## POS (55 GET + 63 izmene u snapshotu)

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
| Narudzbine, stavke | `get_pos_order_item_balances` | ima alat (samo citanje; novac je samo za citanje). `POST /orders/:id/items` POS odbija kljucu (#583) pa ga nema ni u snapshotu |
| Zaposleni | `list_pos_employees`, `get_pos_employee`, `list_pos_employee_roles`, `update_pos_employee`, `delete_pos_employee` | ima alat (`list_pos_employee_roles` dodat; samo deaktivacija, nikad vlasnik, e-posta, PIN, uloge, novi zaposleni) |
| Moduli | `list_pos_modules`, `list_pos_module_audit`, `set_pos_module` | ima alat (`list_pos_module_audit` dodat; zasticeni moduli se ne gase, vidi `PROTECTED_MODULES`) |
| Kuhinja (KDS) i pozivi gostiju | `list_pos_kds_stations`, `get_pos_kds_board`, `get_pos_kds_expo`, `list_pos_kds_items`, `list_pos_guest_requests`, `get_pos_kds_performance` | ima alat (samo citanje; bump, recall i potvrda poziva gosta su rute za izmenu koje kljuc sme, jos bez alata) |
| Placanja i kasa | `list_pos_payment_methods`, `list_pos_payments`, `get_pos_payment`, `list_pos_cash_sessions`, `list_pos_cash_movements`, `get_pos_cash_session_summary` | ima alat (samo citanje; izmena nikad) |
| Izvestaji | `get_pos_sales_daily`, `get_pos_sales_by_item`, `get_pos_sales_by_employee`, `get_pos_margin_by_item`, `get_pos_payments_by_method`, `get_pos_fiscal_summary` | ima alat (samo citanje) |
| Licenca | `get_pos_licence_status` | ima alat (`GET /licence/status`: stanje, kraj perioda, moduli, ogranicenja, upotreba) |
| Popust na narudzbinu | `POST /payments/discounts` | namerno izostavljeno: novac; na POS masteru ga kljuc ni ne sme (`PaymentController` nema `@AllowApiKey`) |
| Predracun, test (trening) rezim, e-Turista | nema | nema rute u cloud-api na masteru: predracun je lokalna stampa na gejtveju, test rezim je na gejtveju (`/fiscal/training-mode`, grana `feat/receipt-kind`), e-Turista u POS-u ne postoji |
| Jos bez alata | `GET /analytics/export/csv`, `/analytics/fiscal/documents`, `/owner/*`, `/restaurants/*`, `/shifts*`, `/audit/*`, `/devices*`, `/legal-entities*`, `/roles*`, `/tenants*` | nije dodato: izvoz i izvestaji vlasnika, smene, revizija i podesavanja su van dozvoljenih oblasti `POS_AREAS` ili nose lične podatke; po potrebi nova grupa |
| Izmene koje kljuc sme, a jos nemaju alat | `POST /orders`, `/orders/:id/send-to-kitchen`, `PATCH /orders/:id/status`, `POST /kds/stations`, `PATCH /kds/stations/:id`, `PATCH /kds/items/:itemId/bump`, `/recall`, `POST /guest-requests/:id/acknowledge`, `/close` | nije dodato: rade uz narudzbinu i kuhinju, traze MINIMAL unos i snapshot sa POS mastera (snapshot je sa `feat/mcp-api-keys`) |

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
| Fakture, knjizne obavesti | `list_/get_invoice(s)`, `list_/get_credit_note(s)` | samo čitanje (vlasnik je uklonio izdavanje, storno i ponovno slanje) |
| Uplate, banka | `list_payments`, `get_payment`, `list_bank_imports`, `list_bank_import_lines` | samo čitanje (vlasnik je uklonio knjiženje, raspodelu, poništavanje uplata i rad sa izvodom: MCP ne dira novac) |
