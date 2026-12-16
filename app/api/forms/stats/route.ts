import { NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { prisma } from "@/lib/prisma"

interface SessionUser {
  id: string
  role?: string | null
  department?: string | null
}

interface CustomSession {
  user: SessionUser
}

type Stats = {
  total: number
  totalRequests: number
  pending: number
  approved: number
  rejected: number
  totalLeave: number
  totalOvertime: number
  totalJobRequisition: number
  totalTrainingRequest: number
  pendingLeave: number
  pendingOvertime: number
  pendingJobRequisition: number
  pendingTrainingRequest: number
  approvedLeave: number
  approvedOvertime: number
  approvedJobRequisition: number
  approvedTrainingRequest: number
  rejectedLeave: number
  rejectedOvertime: number
  rejectedJobRequisition: number
  rejectedTrainingRequest: number
  pendingLeavePercent: number
  pendingOvertimePercent: number
  pendingJobRequisitionPercent: number
  pendingTrainingRequestPercent: number
}

// Small per-instance cache. TTL limits stale data; size cap prevents unbounded growth.
class StatsCache {
  private cache = new Map<string, { data: Stats; timestamp: number }>()
  private readonly ttl = 15_000
  private readonly maxEntries = 200

  get(key: string): Stats | null {
    const entry = this.cache.get(key)
    if (!entry) return null

    if (Date.now() - entry.timestamp > this.ttl) {
      this.cache.delete(key)
      return null
    }

    // Refresh insertion order for simple LRU-like eviction.
    this.cache.delete(key)
    this.cache.set(key, entry)
    return entry.data
  }

  set(key: string, data: Stats) {
    this.cache.delete(key)
    while (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value
      if (!oldestKey) break
      this.cache.delete(oldestKey)
    }
    this.cache.set(key, { data, timestamp: Date.now() })
  }
}

const statsCache = new StatsCache()

function emptyStats(): Stats {
  return {
    total: 0,
    totalRequests: 0,
    pending: 0,
    approved: 0,
    rejected: 0,
    totalLeave: 0,
    totalOvertime: 0,
    totalJobRequisition: 0,
    totalTrainingRequest: 0,
    pendingLeave: 0,
    pendingOvertime: 0,
    pendingJobRequisition: 0,
    pendingTrainingRequest: 0,
    approvedLeave: 0,
    approvedOvertime: 0,
    approvedJobRequisition: 0,
    approvedTrainingRequest: 0,
    rejectedLeave: 0,
    rejectedOvertime: 0,
    rejectedJobRequisition: 0,
    rejectedTrainingRequest: 0,
    pendingLeavePercent: 0,
    pendingOvertimePercent: 0,
    pendingJobRequisitionPercent: 0,
    pendingTrainingRequestPercent: 0,
  }
}

export async function GET() {
  try {
    const session = (await getServerSession(authOptions)) as CustomSession | null

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const role = session.user.role?.toUpperCase() || ""
    const where: Record<string, any> = {}

    
    // Visibility rules:
    // Leader hanya melihat statistik form yang dibuat olehnya,
    // tanpa batasan departemen karyawan.
    if (role === "LEADER") {
      where.createdBy = {
        is: {
          id: session.user.id,
        },
      }
    } else if (role === "SUPERVISOR") {
      where.type = "overtime"
    } else if (role !== "ADMIN" && role !== "HRD") {
      const employee = await prisma.employee.findUnique({
        where: { userId: session.user.id },
        select: { id: true },
      })

      if (!employee) {
        return NextResponse.json(emptyStats())
      }

      where.employeeId = employee.id
    }


    const cacheKey = `stats:${session.user.id}:${role}:${session.user.department || ""}`
    const cached = statsCache.get(cacheKey)
    if (cached) {
      return NextResponse.json(cached, {
        headers: { "Cache-Control": "private, no-store" },
      })
    }

    // Aggregate in PostgreSQL: return only one row per status/type combination.
    const grouped = await prisma.form.groupBy({
      by: ["status", "type"],
      where,
      _count: { _all: true },
    })

    const stats = emptyStats()

    for (const item of grouped) {
      const status = String(item.status).toUpperCase()
      const type = String(item.type).toLowerCase()
      const count = item._count._all

      stats.total += count

      if (status === "PENDING") stats.pending += count
      if (status === "APPROVED") stats.approved += count
      if (status === "REJECTED") stats.rejected += count

      const typeKey = type === "leave"
        ? "Leave"
        : type === "overtime"
          ? "Overtime"
          : type === "job-requisition"
            ? "JobRequisition"
            : type === "training-request"
              ? "TrainingRequest"
              : null

      if (!typeKey) continue

      const totalKey = `total${typeKey}` as keyof Stats
      stats[totalKey] = (stats[totalKey] as number) + count

      if (status === "PENDING" || status === "APPROVED" || status === "REJECTED") {
        const statusKey = `${status.toLowerCase()}${typeKey}` as keyof Stats
        stats[statusKey] = (stats[statusKey] as number) + count
      }
    }

    stats.totalRequests = stats.total

    const percentages: Array<[keyof Stats, keyof Stats, keyof Stats]> = [
      ["pendingLeavePercent", "pendingLeave", "totalLeave"],
      ["pendingOvertimePercent", "pendingOvertime", "totalOvertime"],
      ["pendingJobRequisitionPercent", "pendingJobRequisition", "totalJobRequisition"],
      ["pendingTrainingRequestPercent", "pendingTrainingRequest", "totalTrainingRequest"],
    ]

    for (const [percentKey, pendingKey, totalKey] of percentages) {
      const total = stats[totalKey] as number
      const pending = stats[pendingKey] as number
      stats[percentKey] = total > 0 ? Math.round((pending / total) * 100) : 0
    }

    statsCache.set(cacheKey, stats)

    return NextResponse.json(stats, {
      headers: { "Cache-Control": "private, no-store" },
    })
  } catch (error) {
    console.error("Failed to fetch form statistics:", error)
    return NextResponse.json(
      { error: "Failed to fetch form statistics" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    )
  }
}
