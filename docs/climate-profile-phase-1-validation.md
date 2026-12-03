# Climate profile Phase 1 validation

- Configure sensor/actuator pairs and confirm only opaque references reach the browser.
- Verify the EdgeOne schedule runs once at 02:00 Asia/Shanghai, duplicate triggers are
  idempotent, expired encrypted bindings self-clean, and no browser sampling request occurs.
- Verify daily sample deduplication, two-sample external stabilization, confirmed
  Console-write attribution, 90-day retention, and home-isolated Blob keys.
- Verify browser climate responses never contain `samples`, `observations`, private MIoT
  plans or the revision archive: only 20 recent observations, up to 40 latest pair states,
  counts and the current/reviewed profiles are allowed.
- Seed the v1 namespace, deploy v2, and verify configuration is preserved while samples,
  observations, profiles and runtime state are discarded and every migrated v1 object is
  deleted. Verify identical v1/v2 namespace configuration fails closed.
- Verify periodic ambient/setpoint/mode points can produce a provisional recommendation
  without manual changes. Confirm AC recommendations include mode, while manual changes
  remain higher-weight evidence and are required for a learned cell. Published AC mode
  names must appear in recommendations, history, timelines and matrices instead of enum
  numbers; adding labels to an existing mapping must preserve its history.
- For a multi-service boiler, verify only an explicit thermostat/room-heating setpoint and
  the on/off property on that same service are used. A boiler without that setpoint is not
  offered; domestic-hot-water and boiler-controller fallbacks are never used.
- Change a configured controller's capability revision and verify its old samples,
  observations, profile cells and review pointer are removed before the new property is
  sampled; a former water-heater value must not remain in thermostat history.
- Review sparse/learned matrix cells and observation exclusion, restore, derive, review,
  export, and delete flows on desktop, iPad, narrow mobile, keyboard, and screen reader.
- Run `npm run typecheck`, `npm run lint`, and `npm test`.
- Confirm no Phase 1 endpoint reaches property-set, actions, scenes, automations, or an
  executor. Mocked tests are not live EdgeOne or Xiaomi validation.
