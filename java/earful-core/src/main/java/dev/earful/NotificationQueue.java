package dev.earful;

import java.time.Duration;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.List;
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Consumer;
import org.jspecify.annotations.Nullable;

/**
 * The default dispatcher: delivers notifications one at a time on a background virtual thread, in
 * order. When it holds {@code capacity} notifications, new ones are dropped and logged. Files count
 * against {@code fileBudgetBytes} while queued; a notification whose files would go over it is sent
 * as text alone (its files removed, its files note unchanged), and a delivered notification's bytes
 * are released.
 */
public final class NotificationQueue implements NotificationDispatcher, AutoCloseable {
    private static final System.Logger LOG = System.getLogger("dev.earful");
    private static final Duration CLOSE_WAIT = Duration.ofSeconds(10);

    private final int capacity;
    private final long fileBudgetBytes;
    private final ReentrantLock lock = new ReentrantLock();
    private final Condition changed = lock.newCondition();
    private final Deque<Item> items = new ArrayDeque<>();
    private final Thread worker;
    private long queuedFileBytes;
    private boolean delivering;
    private boolean closed;

    /** One queued notification, with the bytes of its files it holds against the budget. */
    private record Item(
            FeedbackNotification notification,
            Consumer<FeedbackNotification> deliver,
            long bytes) {}

    /** Capacity 200, file budget 48 MiB. */
    public NotificationQueue() {
        this(200, 48L * 1024 * 1024);
    }

    /** A queue with these bounds. */
    public NotificationQueue(int capacity, long fileBudgetBytes) {
        if (capacity < 1 || fileBudgetBytes < 0) {
            throw new IllegalArgumentException(
                    "capacity must be at least 1 and the file budget not negative");
        }
        this.capacity = capacity;
        this.fileBudgetBytes = fileBudgetBytes;
        this.worker = Thread.ofVirtual().name("earful-notifications").start(this::run);
    }

    @Override
    public void dispatch(
            FeedbackNotification notification, Consumer<FeedbackNotification> deliver) {
        lock.lock();
        try {
            if (closed || items.size() >= capacity) {
                LOG.log(
                        System.Logger.Level.WARNING,
                        "Feedback notification queue is full or closed; dropped ("
                                + notification.reportId()
                                + ")");
                return;
            }
            long bytes = fileBytes(notification);
            if (queuedFileBytes + bytes > fileBudgetBytes) {
                // Over the memory budget: the text still goes, the files are already stored.
                items.add(new Item(textOnly(notification), deliver, 0));
            } else {
                queuedFileBytes += bytes;
                items.add(new Item(notification, deliver, bytes));
            }
            changed.signalAll();
        } finally {
            lock.unlock();
        }
    }

    /** The bytes of files in notifications waiting to be delivered (or being delivered). */
    public long queuedFileBytes() {
        lock.lock();
        try {
            return queuedFileBytes;
        } finally {
            lock.unlock();
        }
    }

    /**
     * Waits until every queued notification has been delivered (or failed).
     *
     * @return false if they were not all done within the timeout
     */
    public boolean awaitIdle(Duration timeout) throws InterruptedException {
        long nanos = timeout.toNanos();
        lock.lock();
        try {
            while (!items.isEmpty() || delivering) {
                if (nanos <= 0) {
                    return false;
                }
                nanos = changed.awaitNanos(nanos);
            }
            return true;
        } finally {
            lock.unlock();
        }
    }

    /** Stops taking new notifications and waits up to 10 seconds for queued ones to go out. */
    @Override
    public void close() {
        lock.lock();
        try {
            closed = true;
            changed.signalAll();
        } finally {
            lock.unlock();
        }
        try {
            if (!worker.join(CLOSE_WAIT)) {
                worker.interrupt();
                LOG.log(
                        System.Logger.Level.WARNING,
                        "Feedback notifications still queued after 10 s were dropped");
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private void run() {
        Item item;
        while ((item = next()) != null) {
            deliver(item);
        }
    }

    /** The next notification to deliver, waiting for one; null once closed and drained. */
    private @Nullable Item next() {
        lock.lock();
        try {
            while (items.isEmpty() && !closed) {
                changed.awaitUninterruptibly();
            }
            Item item = items.poll();
            delivering = item != null;
            return item;
        } finally {
            lock.unlock();
        }
    }

    private void deliver(Item item) {
        try {
            item.deliver().accept(item.notification());
        } catch (RuntimeException e) {
            LOG.log(
                    System.Logger.Level.WARNING,
                    "Feedback notification could not be delivered ("
                            + item.notification().reportId()
                            + ")",
                    e);
        } finally {
            release(item);
        }
    }

    private void release(Item item) {
        lock.lock();
        try {
            queuedFileBytes -= item.bytes();
            delivering = false;
            changed.signalAll();
        } finally {
            lock.unlock();
        }
    }

    private static long fileBytes(FeedbackNotification notification) {
        long total = 0;
        for (NotificationFile file : notification.files()) {
            total += file.bytes().length;
        }
        return total;
    }

    private static FeedbackNotification textOnly(FeedbackNotification n) {
        return new FeedbackNotification(
                n.reportId(),
                n.title(),
                n.category(),
                n.message(),
                n.page(),
                n.replyPossible(),
                n.reporterLabel(),
                n.createdAt(),
                List.of(),
                n.filesNote());
    }
}
