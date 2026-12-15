
import { NextResponse, type NextRequest } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { prisma } from "@/lib/prisma"

type RouteContext = {
  params: Promise<{ id: string }>
}

interface CustomSession {
  user: {
    id: string
    role: string
  }
}

type EmployeePatchBody = {
  employeeCode?: string
  name?: string
  department?: string
  position?: string
  isActive?: boolean
  leave?: {
    year?: number
    total?: number
    used?: number
  }
}

const employeeSelect = {
  id: true,
  employeeCode: true,
  name: true,
  department: true,
  position: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const

function errorResponse(message: string, status: number) {
  return NextResponse.json({ error: message }, { status })
}

const normalizeRole = (role?: string | null) =>
  role?.toUpperCase() ?? ""

class RouteError extends Error {
  status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

// Ambil satu saldo berjalan.
// Jika ditemukan lebih dari satu record, hentikan proses
// agar tidak salah memilih saldo karyawan.
async function getActiveLeaveBalance(
  db: typeof prisma | Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  employeeId: string
) {
  const balances = await db.leaveBalance.findMany({
    where: { employeeId },
    orderBy: { year: "asc" },
    take: 2,
  })

  if (balances.length > 1) {
    throw new RouteError(
      "Employee has multiple leave balance records. Please reconcile the balances first.",
      409
    )
  }

  return balances[0] ?? null
}

// ========================================
// GET EMPLOYEE DETAIL + ONGOING LEAVE BALANCE
// ========================================

export async function GET(
  _req: NextRequest,
  context: RouteContext
) {
  try {
    const { id } = await context.params

    const employee = await prisma.employee.findUnique({
      where: { id },
      select: employeeSelect,
    })

    if (!employee) {
      return errorResponse("Employee not found", 404)
    }

    const leaveBalance = await getActiveLeaveBalance(
      prisma,
      id
    )

    const total = Number(leaveBalance?.total ?? 0)
    const used = Number(leaveBalance?.used ?? 0)

    return NextResponse.json({
      employee,
      leave: {
        // Tahun ini hanya menjadi identitas record lama,
        // bukan penentu saldo cuti yang aktif.
        year: leaveBalance?.year ?? new Date().getFullYear(),
        total,
        used,
        remaining: total - used,
      },
    })
  } catch (error) {
    console.error("[GET EMPLOYEE]", error)

    if (error instanceof RouteError) {
      return errorResponse(error.message, error.status)
    }

    return errorResponse(
      "Failed to retrieve employee information",
      500
    )
  }
}

// ========================================
// PATCH EMPLOYEE + ONGOING LEAVE BALANCE
// ADMIN & HRD ONLY
// ========================================

export async function PATCH(
  req: NextRequest,
  context: RouteContext
) {
  try {
    // Authentication and authorization
    const session = (await getServerSession(
      authOptions
    )) as CustomSession | null

    const role = normalizeRole(session?.user?.role)

    if (!session || !["ADMIN", "HRD"].includes(role)) {
      return errorResponse("Forbidden", 403)
    }

    const { id } = await context.params
    const body = (await req.json()) as EmployeePatchBody

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorResponse("Invalid request body", 400)
    }

    const existingEmployee = await prisma.employee.findUnique({
      where: { id },
      select: { id: true },
    })

    if (!existingEmployee) {
      return errorResponse("Employee not found", 404)
    }

    // Validate employee fields
    const employeeData: {
      employeeCode?: string
      name?: string
      department?: string
      position?: string
      isActive?: boolean
    } = {}

    for (const field of [
      "employeeCode",
      "name",
      "department",
      "position",
    ] as const) {
      if (body[field] !== undefined) {
        if (typeof body[field] !== "string") {
          return errorResponse(`${field} must be a string`, 400)
        }

        const value = body[field].trim()

        if (
          (field === "employeeCode" || field === "name") &&
          !value
        ) {
          return errorResponse(`${field} cannot be empty`, 400)
        }

        employeeData[field] = value
      }
    }

    if (body.isActive !== undefined) {
      if (typeof body.isActive !== "boolean") {
        return errorResponse("isActive must be a boolean", 400)
      }

      employeeData.isActive = body.isActive
    }

    // Validate leave input
    let leaveInput: {
      year: number
      total?: number
      used?: number
    } | null = null

    if (body.leave !== undefined) {
      if (
        !body.leave ||
        typeof body.leave !== "object" ||
        Array.isArray(body.leave)
      ) {
        return errorResponse("Invalid leave data", 400)
      }

      const { year, total, used } = body.leave

      const requestedYear = year ?? new Date().getFullYear()

      if (
        !Number.isInteger(requestedYear) ||
        requestedYear < 2000 ||
        requestedYear > 2100
      ) {
        return errorResponse("Invalid leave year", 400)
      }

      if (
        total !== undefined &&
        (!Number.isInteger(total) || total < 0)
      ) {
        return errorResponse(
          "Leave total must be a non-negative whole number",
          400
        )
      }

      if (
        used !== undefined &&
        (!Number.isInteger(used) || used < 0)
      ) {
        return errorResponse(
          "Used leave must be a non-negative whole number",
          400
        )
      }

      // Do not use the requested year to select an existing balance.
      // Existing balance remains the employee's ongoing balance.
      const activeBalance = await getActiveLeaveBalance(
        prisma,
        id
      )

      const nextTotal =
        total !== undefined
          ? total
          : Number(activeBalance?.total ?? 0)

      const nextUsed =
        used !== undefined
          ? used
          : Number(activeBalance?.used ?? 0)

      if (nextUsed > nextTotal) {
        return errorResponse(
          "Used leave cannot exceed total leave",
          400
        )
      }

      leaveInput = {
        year: activeBalance?.year ?? requestedYear,
        total,
        used,
      }
    }

    if (
      Object.keys(employeeData).length === 0 &&
      leaveInput === null
    ) {
      return errorResponse("No data provided to update", 400)
    }

    // Atomic database update
    const result = await prisma.$transaction(async (tx) => {
      const employee =
        Object.keys(employeeData).length > 0
          ? await tx.employee.update({
              where: { id },
              data: employeeData,
              select: employeeSelect,
            })
          : await tx.employee.findUniqueOrThrow({
              where: { id },
              select: employeeSelect,
            })

      let leave = null

      if (leaveInput) {
        // Re-read the active balance inside the transaction.
        const activeBalance = await getActiveLeaveBalance(
          tx,
          id
        )

        const nextTotal =
          leaveInput.total !== undefined
            ? leaveInput.total
            : Number(activeBalance?.total ?? 0)

        const nextUsed =
          leaveInput.used !== undefined
            ? leaveInput.used
            : Number(activeBalance?.used ?? 0)

        if (nextUsed > nextTotal) {
          throw new RouteError(
            "Used leave cannot exceed total leave",
            400
          )
        }

        const balance = activeBalance
          ? await tx.leaveBalance.update({
              where: { id: activeBalance.id },
              data: {
                total: nextTotal,
                used: nextUsed,
              },
            })
          : await tx.leaveBalance.create({
              data: {
                employeeId: id,
                year: leaveInput.year,
                total: nextTotal,
                used: nextUsed,
              },
            })

        const total = Number(balance.total)
        const used = Number(balance.used)

        leave = {
          year: balance.year,
          total,
          used,
          remaining: total - used,
        }
      }

      return { employee, leave }
    })

    return NextResponse.json({
      success: true,
      message: "Employee updated successfully",
      employee: result.employee,
      ...(result.leave && { leave: result.leave }),
    })
  } catch (error) {
    console.error("[PATCH EMPLOYEE]", error)

    if (error instanceof RouteError) {
      return errorResponse(error.message, error.status)
    }

    return errorResponse(
      "Failed to update employee information",
      500
    )
  }
}

// ========================================
// DELETE EMPLOYEE
// ADMIN & HRD ONLY
// ========================================

export async function DELETE(
  _req: NextRequest,
  context: RouteContext
) {
  try {
    const session = (await getServerSession(
      authOptions
    )) as CustomSession | null

    const role = normalizeRole(session?.user?.role)

    if (!session || !["ADMIN", "HRD"].includes(role)) {
      return errorResponse("Forbidden", 403)
    }

    const { id } = await context.params

    const employee = await prisma.employee.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        employeeCode: true,
        _count: {
          select: {
            forms: true,
            leaveTransactions: true,
          },
        },
      },
    })

    if (!employee) {
      return errorResponse("Employee not found", 404)
    }

    // Protect historical records
    if (
      employee._count.forms > 0 ||
      employee._count.leaveTransactions > 0
    ) {
      return NextResponse.json(
        {
          error:
            "Employee has historical forms or leave transactions. Deactivate instead of deleting.",
          relatedForms: employee._count.forms,
          relatedLeaveTransactions:
            employee._count.leaveTransactions,
        },
        { status: 409 }
      )
    }

    await prisma.$transaction(async (tx) => {
      const currentEmployee = await tx.employee.findUnique({
        where: { id },
        select: {
          _count: {
            select: {
              forms: true,
              leaveTransactions: true,
            },
          },
        },
      })

      if (!currentEmployee) {
        throw new Error("Employee not found")
      }

      if (
        currentEmployee._count.forms > 0 ||
        currentEmployee._count.leaveTransactions > 0
      ) {
        throw new Error(
          "Employee has historical records and cannot be deleted"
        )
      }

      await tx.employee.delete({
        where: { id },
      })
    })

    return NextResponse.json({
      success: true,
      message: `Employee ${employee.name} deleted successfully`,
      deletedEmployee: {
        id: employee.id,
        employeeCode: employee.employeeCode,
        name: employee.name,
      },
    })
  } catch (error) {
    console.error("[DELETE EMPLOYEE]", error)

    if (
      error instanceof Error &&
      error.message === "Employee not found"
    ) {
      return errorResponse("Employee not found", 404)
    }

    if (
      error instanceof Error &&
      error.message.includes("historical")
    ) {
      return errorResponse(error.message, 409)
    }

    return errorResponse(
      "Failed to delete employee",
      500
    )
  }
}
