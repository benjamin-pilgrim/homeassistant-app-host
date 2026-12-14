import { defineApp, useConfig, useEntity, useService } from "@ha-app-host/react";

function Light() {
  const { entity } = useConfig<{ entity: string }>();
  const light = useEntity(entity);
  const toggle = useService("light", "toggle");
  if (!light) return <span>Select a light</span>;
  return (
    <button onClick={() => toggle({ entity_id: entity })}>
      {String(light.attributes.friendly_name)}: {light.state}
    </button>
  );
}

export default defineApp(Light);
