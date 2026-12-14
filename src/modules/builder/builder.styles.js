// Design tokens supported by the visitor app. These names are part of the versioned block contract.
const spacing = ["space.none", "space.xxs", "space.xs", "space.sm", "space.md", "space.lg", "space.xl", "space.2xl", "space.3xl", "space.4xl", "space.5xl", "space.6xl", "space.7xl", "space.8xl", "space.9xl", "space.10xl"];
module.exports = Object.freeze({
  colour: ["text.primary", "text.secondary", "text.muted", "text.subtle", "text.heading", "text.body", "text.inverse", "brand.primary", "accent.danger", "accent.success", "accent.info", "accent.warning"],
  background: ["surface.none", "surface.page", "surface.card", "surface.muted", "surface.warm", "surface.success", "surface.info", "surface.warning", "surface.danger", "brand.primary", "brand.strong", "brand.surface"],
  text_size: ["size.xs", "size.sm", "size.md", "size.base", "size.lg", "size.xl", "size.2xl", "size.3xl", "size.4xl", "size.5xl", "size.6xl", "size.7xl"],
  font_style: ["normal","italic"],
  text_weight: ["weight.regular", "weight.medium", "weight.semi_bold", "weight.bold", "weight.extra_bold"],
  align: ["left", "centre", "right"],
  spacing_top: spacing,
  spacing_bottom: spacing,
  spacing_left: spacing,
  spacing_right: spacing,
  gap: spacing,
  radius: ["radius.none", "radius.xs", "radius.sm", "radius.md", "radius.lg", "radius.xl", "radius.2xl", "radius.3xl", "radius.pill", "radius.capsule", "radius.full"],
  shadow: ["shadow.none", "shadow.card", "shadow.pill", "shadow.dropdown"],
  width: ["width.auto", "width.full", "width.wide", "width.content", "width.narrow", "width.form"],
  height: ["height.auto", "height.xs", "height.sm", "height.md", "height.lg", "height.xl"],
  picture_shape: ["shape.natural", "shape.square", "shape.landscape", "shape.wide", "shape.portrait", "shape.circle"],
  picture_fit: ["fit.cover", "fit.contain"],
});
