export function mount(container, context) {
  const field = document.createElement("ha-card");
  field.style.cssText = "display:block;padding:24px";
  container.append(field);
  const render = () => {
    const { config, hass } = context;
    const entity = hass.states[config.entity ?? "sun.sun"];
    field.textContent = entity
      ? `${entity.attributes.friendly_name}: ${hass.formatEntityState(entity)}`
      : "Select an entity";
  };
  render();
  return context.subscribe(render);
}
