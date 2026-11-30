import * as ts from "typescript";
import { BinaryWriter } from "@bufbuild/protobuf/wire";
import {
  CodeGeneratorRequest,
  FieldDescriptorProto_Label as Label,
  FieldDescriptorProto_Type as Type,
  FileDescriptorProto,
} from "ts-proto-descriptors";
import { createFileContext } from "../src/context";
import { generateFile, makeUtils } from "../src/main";
import { getTsPoetOpts, optionsFromParameter } from "../src/options";
import { createTypeMap } from "../src/types";

const file = FileDescriptorProto.fromPartial({
  name: "merge.proto",
  package: "merge",
  syntax: "proto3",
  messageType: [
    {
      name: "Child",
      field: [
        { name: "first", number: 1, type: Type.TYPE_INT32, label: Label.LABEL_OPTIONAL },
        { name: "second", number: 2, type: Type.TYPE_INT32, label: Label.LABEL_OPTIONAL },
        { name: "nested", number: 3, type: Type.TYPE_MESSAGE, typeName: ".merge.Child", label: Label.LABEL_OPTIONAL },
        { name: "items", number: 4, type: Type.TYPE_INT32, label: Label.LABEL_REPEATED },
      ],
    },
    {
      name: "Parent",
      oneofDecl: [{ name: "choice" }],
      nestedType: [
        {
          name: "Entry",
          options: { mapEntry: true },
          field: [
            { name: "key", number: 1, type: Type.TYPE_STRING, label: Label.LABEL_OPTIONAL },
            {
              name: "value",
              number: 2,
              type: Type.TYPE_MESSAGE,
              typeName: ".merge.Child",
              label: Label.LABEL_OPTIONAL,
            },
          ],
        },
      ],
      field: [
        { name: "child", number: 1, type: Type.TYPE_MESSAGE, typeName: ".merge.Child", label: Label.LABEL_OPTIONAL },
        { name: "children", number: 2, type: Type.TYPE_MESSAGE, typeName: ".merge.Child", label: Label.LABEL_REPEATED },
        {
          name: "selected",
          number: 3,
          type: Type.TYPE_MESSAGE,
          typeName: ".merge.Child",
          label: Label.LABEL_OPTIONAL,
          oneofIndex: 0,
        },
        { name: "other", number: 4, type: Type.TYPE_STRING, label: Label.LABEL_OPTIONAL, oneofIndex: 0 },
        {
          name: "entries",
          number: 5,
          type: Type.TYPE_MESSAGE,
          typeName: ".merge.Parent.Entry",
          label: Label.LABEL_REPEATED,
        },
      ],
    },
  ],
});

// Descriptor proto optional fields must be absent, as in a protoc request.
for (const field of [
  ...file.messageType[0].field,
  ...file.messageType[1].field.filter((f) => f.number !== 3 && f.number !== 4),
  ...file.messageType[1].nestedType[0].field,
]) {
  Reflect.deleteProperty(field, "oneofIndex");
}

function generate(parameter: string, descriptor = file) {
  const options = optionsFromParameter(parameter);
  const request = CodeGeneratorRequest.fromPartial({ protoFile: [descriptor], fileToGenerate: [descriptor.name] });
  const ctx = {
    typeMap: createTypeMap(request, options),
    options,
    utils: makeUtils(options),
    currentFile: createFileContext(descriptor),
  };
  const [path, code] = generateFile(ctx, descriptor);
  const source = code.toString({ ...getTsPoetOpts(options, "", "", descriptor.name), path });
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const exports: any = {};
  new Function("require", "exports", compiled.outputText)(require, exports);
  return (bytes: Uint8Array) =>
    options.outputStandaloneFunctions ? exports.parentDecode(bytes) : exports.Parent.decode(bytes);
}

function child(first: number | undefined, second?: number): Uint8Array {
  const w = new BinaryWriter();
  if (first !== undefined) w.uint32(8).int32(first);
  if (second !== undefined) w.uint32(16).int32(second);
  return w.finish();
}
function messages(field: number, ...parts: Uint8Array[]): Uint8Array {
  const w = new BinaryWriter();
  for (const part of parts) w.uint32((field << 3) | 2).bytes(part);
  return w.finish();
}

describe.each([
  "",
  "oneof=unions",
  "oneof=unions-value",
  "outputStandaloneFunctions=true",
  "useNullAsOptional=true",
  "usePrototypeForDefaults=true",
  "useOptionals=all,initializeFieldsAsUndefined=false",
  "useReadonlyTypes=true",
])("message merging (%s)", (parameter) => {
  const decode = generate(parameter);
  it("retains fields omitted by later occurrences", () => {
    expect(decode(messages(1, child(7), child(undefined, 9))).child).toMatchObject({ first: 7, second: 9 });
  });
  it("overwrites an explicitly encoded scalar default", () => {
    expect(decode(messages(1, child(7, 9), child(0))).child).toMatchObject({ first: 0, second: 9 });
  });
  it("merges nested messages recursively and appends repeated scalars", () => {
    const a = new BinaryWriter().uint32(26).bytes(child(7)).uint32(32).int32(1).finish();
    const b = new BinaryWriter().uint32(26).bytes(child(undefined, 9)).uint32(34).bytes(Uint8Array.of(2, 3)).finish();
    expect(decode(messages(1, a, b)).child).toMatchObject({ nested: { first: 7, second: 9 }, items: [1, 2, 3] });
  });
  it("merges repeated value fields within one map entry", () => {
    const entry = new BinaryWriter()
      .uint32(10)
      .string("key")
      .raw(messages(2, child(7), child(undefined, 9)))
      .finish();
    expect(decode(messages(5, entry)).entries.key).toMatchObject({ first: 7, second: 9 });
  });
  it("replaces values across separate map entries with the same key", () => {
    const a = new BinaryWriter()
      .uint32(10)
      .string("key")
      .raw(messages(2, child(7)))
      .finish();
    const b = new BinaryWriter()
      .uint32(10)
      .string("key")
      .raw(messages(2, child(undefined, 9)))
      .finish();
    expect(decode(messages(5, a, b)).entries.key).toMatchObject({ second: 9 });
    expect(decode(messages(5, a, b)).entries.key.first ?? 0).toBe(0);
  });
  it("keeps repeated message elements separate", () => {
    const result = decode(messages(2, child(7), child(undefined, 9))).children;
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ first: 7 });
    expect(result[1]).toMatchObject({ second: 9 });
    expect(result[1].first ?? 0).toBe(0);
  });
  {
    const selected = (message: any) =>
      parameter === "oneof=unions"
        ? message.choice.selected
        : parameter === "oneof=unions-value"
          ? message.choice.value
          : message.selected;
    it("merges consecutive occurrences of the same oneof member", () => {
      expect(selected(decode(messages(3, child(7), child(undefined, 9))))).toMatchObject({ first: 7, second: 9 });
    });
    it("does not retain a message when a different oneof member intervenes", () => {
      const bytes = new BinaryWriter()
        .raw(messages(3, child(7)))
        .uint32(34)
        .string("other")
        .raw(messages(3, child(undefined, 9)))
        .finish();
      const result = selected(decode(bytes));
      expect(result).toMatchObject({ second: 9 });
      expect(result.first ?? 0).toBe(0);
    });
  }
});

const groups = FileDescriptorProto.fromPartial({
  name: "groups.proto",
  package: "groups",
  syntax: "proto2",
  messageType: [
    {
      name: "Parent",
      nestedType: [
        {
          name: "Child",
          field: [
            { name: "first", number: 1, type: Type.TYPE_INT32, label: Label.LABEL_OPTIONAL },
            { name: "second", number: 2, type: Type.TYPE_INT32, label: Label.LABEL_OPTIONAL },
          ],
        },
      ],
      field: [
        {
          name: "child",
          number: 1,
          type: Type.TYPE_GROUP,
          typeName: ".groups.Parent.Child",
          label: Label.LABEL_OPTIONAL,
        },
      ],
    },
  ],
});
for (const field of [...groups.messageType[0].field, ...groups.messageType[0].nestedType[0].field])
  Reflect.deleteProperty(field, "oneofIndex");
it("merges proto2 groups", () => {
  const bytes = new BinaryWriter()
    .uint32(11)
    .raw(child(7))
    .uint32(12)
    .uint32(11)
    .raw(child(undefined, 9))
    .uint32(12)
    .finish();
  expect(generate("", groups)(bytes).child).toMatchObject({ first: 7, second: 9 });
});
