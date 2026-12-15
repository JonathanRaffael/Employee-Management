
import { NextResponse, type NextRequest } from "next/server"
import { prisma } from "@/lib/prisma"

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params

  // 1. Cari employee berdasarkan userId
  const employee = await prisma.employee.findUnique({
    where: { userId: id },
    select: {
      id: true,
      employeeCode: true,
      name: true,
    },
  })

  if (!employee) {
    return NextResponse.json(
      { error: "Employee not found" },
      { status: 404 }
    )
  }

  // 2. Ambil saldo berjalan karyawan.
  // Tidak bergantung pada tahun kalender.
  const leaveBalance = await prisma.leaveBalance.findFirst({
    where: {
      employeeId: employee.id,
    },
    orderBy: {
      year: "asc",
    },
    select: {
      id: true,
      year: true,
      total: true,
      used: true,
    },
  })

  // 3. Konversi Prisma Decimal ke number
  const total = Number(leaveBalance?.total ?? 0)
  const used = Number(leaveBalance?.used ?? 0)
  const remaining = Math.max(total - used, 0)

  // 4. Response
  return NextResponse.json({
    employee,
    leave: {
      total,
      used,
      remaining,
    },
  })
}
