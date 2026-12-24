import { Schema } from 'effect';
import { colorUtilityFields } from '../../capabilities/catalogue/index.js';

const indexedMappingField = (type: 'keyword' | 'float' | 'integer' | 'long') =>
  Schema.Struct({
    type: Schema.Literal(type),
    index: Schema.optionalKey(Schema.Boolean),
    doc_values: Schema.optionalKey(Schema.Boolean),
  }).check(Schema.makeFilter((field) => field.index !== false && field.doc_values !== false));
// Projection writes ISO timestamps, including those supplied by upstream events.
const isoDateMappingField = Schema.Struct({
  type: Schema.Literal('date'),
  index: Schema.optionalKey(Schema.Boolean),
  doc_values: Schema.optionalKey(Schema.Boolean),
  format: Schema.optionalKey(Schema.String),
}).check(
  Schema.makeFilter(
    (field) =>
      field.index !== false &&
      field.doc_values !== false &&
      (field.format === undefined ||
        field.format
          .split('||')
          .some(
            (format) =>
              format === 'strict_date_optional_time' ||
              format === 'strict_date_optional_time_nanos' ||
              format === 'date_optional_time'
          ))
  )
);
const disabledMappingObject = Schema.Struct({
  type: Schema.Literal('object'),
  enabled: Schema.Literal(false),
});
/** Whether an existing index stores and searches wallpapers as the projection requires. */
export function compatibleWallpaperMapping(name: string, body: unknown): boolean {
  const observed = Schema.decodeUnknownOption(
    Schema.Struct({
      [name]: Schema.Struct({
        mappings: Schema.Struct({
          _source: Schema.Struct({
            excludes: Schema.Array(Schema.String),
            includes: Schema.optionalKey(Schema.Array(Schema.String)),
            enabled: Schema.optionalKey(Schema.Boolean),
          }),
          properties: Schema.Struct({
            wallpaperId: indexedMappingField('keyword'),
            userId: indexedMappingField('keyword'),
            colorReady: indexedMappingField('keyword'),
            colorSnapshot: disabledMappingObject,
            colorOrder: Schema.Struct({
              type: Schema.Literal('keyword'),
              index: Schema.Literal(false),
            }),
            uploadedAt: isoDateMappingField,
            updatedAt: isoDateMappingField,
            utilities: Schema.Struct({
              type: Schema.optionalKey(Schema.Literal('object')),
              enabled: Schema.optionalKey(Schema.Literal(true)),
              dynamic: Schema.Literal('strict'),
              properties: Schema.Record(Schema.String, indexedMappingField('float')),
            }),
          }),
        }),
      }),
    })
  )(body);
  return !(
    observed._tag === 'None' ||
    observed.value[name].mappings._source.enabled === false ||
    (observed.value[name].mappings._source.includes?.length ?? 0) !== 0 ||
    observed.value[name].mappings._source.excludes.length !== 1 ||
    observed.value[name].mappings._source.excludes[0] !== 'utilities' ||
    Object.keys(observed.value[name].mappings.properties.utilities.properties).length !==
      colorUtilityFields.length ||
    !colorUtilityFields.every(
      (key) => observed.value[name].mappings.properties.utilities.properties[key] !== undefined
    )
  );
}
