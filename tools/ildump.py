"""Minimal .NET IL dumper: prints type/method list and IL bodies with resolved tokens."""
import sys

import dnfile
from dncil.cil.body import CilMethodBody
from dncil.cil.body.reader import CilMethodBodyReaderBase


class DnfileBodyReader(CilMethodBodyReaderBase):
    def __init__(self, pe, row):
        self.pe = pe
        self.offset = self.pe.get_offset_from_rva(row.Rva)

    def read(self, n):
        data = self.pe.get_data(self.pe.get_rva_from_offset(self.offset), n)
        self.offset += n
        return data

    def tell(self):
        return self.offset

    def seek(self, offset):
        self.offset = offset
        return self.offset


def resolve(pe, token):
    tables = pe.net.mdtables
    table = token >> 24
    rid = token & 0xFFFFFF
    try:
        if table == 0x0A:  # MemberRef
            row = tables.MemberRef.rows[rid - 1]
            name = str(row.Name)
            cls = row.Class.row
            if cls is not None:
                parent = getattr(cls, "TypeName", None) or getattr(cls, "Name", None)
                return f"{parent}::{name}"
            return name
        if table == 0x06:  # MethodDef
            row = tables.MethodDef.rows[rid - 1]
            return str(row.Name)
        if table == 0x04:  # Field
            row = tables.Field.rows[rid - 1]
            return str(row.Name)
        if table == 0x01:  # TypeRef
            row = tables.TypeRef.rows[rid - 1]
            return f"{row.TypeNamespace}.{row.TypeName}"
        if table == 0x02:  # TypeDef
            row = tables.TypeDef.rows[rid - 1]
            return str(row.TypeName)
        if table == 0x70:  # UserString
            heap = pe.net.user_strings
            us = heap.get(rid)
            return repr(getattr(us, "value", us))
    except Exception as exc:  # pragma: no cover
        return f"<{token:#x}:{exc}>"
    return f"<{token:#x}>"


def iter_methods(pe):
    for trow in pe.net.mdtables.TypeDef.rows:
        methods = []
        for idx in trow.MethodList or []:
            methods.append((pe.net.mdtables.MethodDef.rows[idx.row_index - 1], idx.row_index))
        yield trow, methods


def main(path, only=None):
    pe = dnfile.dnPE(path)
    for trow, methods in iter_methods(pe):
        tname = f"{trow.TypeNamespace}.{trow.TypeName}"
        if only and only.lower() not in tname.lower():
            continue
        print(f"\n===== {tname} =====")
        for mrow, rid in methods:
            print(f"\n--- {tname}::{mrow.Name} (rid={rid}, rva={mrow.Rva:#x}) ---")
            if not mrow.Rva:
                continue
            try:
                body = CilMethodBody(DnfileBodyReader(pe, mrow))
            except Exception as exc:
                print(f"  <body error {exc}>")
                continue
            for insn in body.instructions:
                operand = insn.operand
                raw = getattr(operand, "value", operand)
                if isinstance(raw, int) and insn.opcode.name.lower().startswith(
                    ("ldstr", "call", "newobj", "ldfld", "stfld", "ldsfld", "stsfld", "ldtoken", "ldftn", "castclass", "isinst")
                ):
                    operand = resolve(pe, raw)
                print(f"  {insn.offset:04x} {insn.opcode.name:12s} {operand}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None)
