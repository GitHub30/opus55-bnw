/**
 * Engine constants. Numeric values deliberately match the conventions the ported scene code was written
 * with (side / blending / texture enums), so data tables keep working unchanged.
 */
export const FrontSide = 0;
export const BackSide = 1;
export const DoubleSide = 2;
export type Side = typeof FrontSide | typeof BackSide | typeof DoubleSide;

export const NoBlending = 0;
export const NormalBlending = 1;
export const AdditiveBlending = 2;
export const SubtractiveBlending = 3;
export const MultiplyBlending = 4;
export const CustomBlending = 5;
/** Premultiplied-alpha "over": src = rgb * a already, out = src + dst * (1 - a). */
export const PremultipliedBlending = 6;
export type Blending = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export const AddEquation = 100;
export const SubtractEquation = 101;
export const ReverseSubtractEquation = 102;
export const MinEquation = 103;
export const MaxEquation = 104;
export type BlendEquation = 100 | 101 | 102 | 103 | 104;

export const ZeroFactor = 200;
export const OneFactor = 201;
export const SrcColorFactor = 202;
export const OneMinusSrcColorFactor = 203;
export const SrcAlphaFactor = 204;
export const OneMinusSrcAlphaFactor = 205;
export const DstAlphaFactor = 206;
export const OneMinusDstAlphaFactor = 207;
export const DstColorFactor = 208;
export const OneMinusDstColorFactor = 209;
export const SrcAlphaSaturateFactor = 210;
export type BlendFactor = 200 | 201 | 202 | 203 | 204 | 205 | 206 | 207 | 208 | 209 | 210;

export const RepeatWrapping = 1000;
export const ClampToEdgeWrapping = 1001;
export const MirroredRepeatWrapping = 1002;
export type Wrapping = 1000 | 1001 | 1002;

export const NearestFilter = 1003;
export const NearestMipmapNearestFilter = 1004;
export const NearestMipmapLinearFilter = 1005;
export const LinearFilter = 1006;
export const LinearMipmapNearestFilter = 1007;
export const LinearMipmapLinearFilter = 1008;
export type MagFilter = typeof NearestFilter | typeof LinearFilter;
export type MinFilter = 1003 | 1004 | 1005 | 1006 | 1007 | 1008;

export const UnsignedByteType = 1009;
export const ByteType = 1010;
export const ShortType = 1011;
export const UnsignedShortType = 1012;
export const IntType = 1013;
export const UnsignedIntType = 1014;
export const FloatType = 1015;
export const HalfFloatType = 1016;
export type TextureDataType = 1009 | 1010 | 1011 | 1012 | 1013 | 1014 | 1015 | 1016;

export const AlphaFormat = 1021;
export const RGBAFormat = 1023;
export const RedFormat = 1028;
export const RGFormat = 1030;
export type PixelFormat = 1021 | 1023 | 1028 | 1030;

export const NoColorSpace = '';
export const SRGBColorSpace = 'srgb';
export const LinearSRGBColorSpace = 'srgb-linear';
export type ColorSpace = '' | 'srgb' | 'srgb-linear';

export const StaticDrawUsage = 35044;
export const DynamicDrawUsage = 35048;
export const StreamDrawUsage = 35040;
export type Usage = 35044 | 35048 | 35040;

/** Depth compare (renderer uses reversed-Z: larger depth = closer). */
export const NeverDepth = 0;
export const AlwaysDepth = 1;
export const LessDepth = 2;
export const LessEqualDepth = 3;
export const EqualDepth = 4;
export const GreaterEqualDepth = 5;
export const GreaterDepth = 6;
export const NotEqualDepth = 7;
export type DepthModes = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
